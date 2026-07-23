// Company news via Google News RSS (free, no key): headlines for "<company>", keyword-classified
// into GTM-relevant classes — leadership change, expansion, layoffs, partnership, launch, funding.
// Facts = the recent news picture; signals = NEW post-baseline items of a classified type (the
// "other" bucket stays in facts but never signals — headline noise isn't a sales trigger).
import { createHash } from "node:crypto";
import { dbGetDomainState, dbReplaceDomainState } from "../db.ts";
import { companyNameMatches } from "./company.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0)";
const WINDOW_DAYS = 45;
const MAX_SIGNALS = 5; // per scan — a press blitz shouldn't flood the feed

const CLASSES: Array<[string, RegExp]> = [
  ["news-leadership", /\b(appoints?|names?( \w+)? as|hires?|joins as|new (ceo|cfo|cmo|cro|coo|cto|chief \w+|vp |president)|promotes?|steps? down|departs?|resigns?)\b/i],
  ["news-layoffs", /\b(lay ?offs?|job cuts?|cuts \d+|restructur\w+|downsiz\w+|workforce reduction)\b/i],
  ["news-funding", /\b(raises? \$|raises? \d+|series [a-e]\b|seed round|funding round|secures? \$|valuation)\b/i],
  ["news-expansion", /\b(expands?|expansion|opens? (a )?(new )?(office|hq|headquarters|facility|plant)|enters? the \w+ market|launches? in [A-Z])\b/],
  ["news-partnership", /\b(partners? with|partnership|teams? up with|collaborat\w+|integrat(es|ion) with|joint venture)\b/i],
  ["news-launch", /\b(launches?|unveils?|introduces?|releases?|debuts?|announces? (its |the )?(new )?\w+ (product|platform|feature|app|tool))\b/i],
];
const classify = (title: string): string => {
  for (const [type, re] of CLASSES) if (re.test(title)) return type;
  return "news-other";
};
const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const unescapeXml = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

interface NewsItem { title: string; link: string; date: string; source: string }
function parseRss(xml: string): NewsItem[] {
  const items: NewsItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1]!;
    const title = unescapeXml((/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(block)?.[1] ?? "").trim());
    const link = (/<link>([\s\S]*?)<\/link>/.exec(block)?.[1] ?? "").trim();
    const date = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(block)?.[1] ?? "").trim();
    const source = unescapeXml((/<source[^>]*>([\s\S]*?)<\/source>/.exec(block)?.[1] ?? "").trim());
    if (title && link) items.push({ title, link, date, source });
  }
  return items;
}

export const newsProducer: SignalProducer = {
  key: "news",
  label: "Company news",
  description: "Google News headlines classified into leadership, funding, layoffs, expansion, partnership, launch.",
  needsCompany: true,
  async check(domain, ctx): Promise<ProducerResult> {
    const company = (ctx.company ?? "").trim();
    if (!company) return { facts: { News: "no company name resolved" }, signals: [] };
    let items: NewsItem[] = [];
    try {
      const res = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${company}"`)}&hl=en-US&gl=US&ceid=US:en`, {
        headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      items = parseRss(await res.text());
    } catch {
      return { facts: { News: "feed unavailable — will retry next scan" }, signals: [] }; // state untouched
    }
    const now = Date.now();
    // Window + relevance: the headline must mention the company as a WHOLE WORD/PHRASE, not a bare
    // substring — a short/stem name like "Box" or "Ramp" must not match "Dropbox" or "on-ramp".
    const recent = items.filter((i) => {
      const t = new Date(i.date).getTime();
      return (!i.date || (isFinite(t) && now - t <= WINDOW_DAYS * 86400e3)) && companyNameMatches(company, i.title);
    });
    const classed = recent.map((i) => ({ ...i, type: classify(i.title) }));
    const interesting = classed.filter((i) => i.type !== "news-other");

    const facts: Record<string, string> = {
      [`News (${WINDOW_DAYS}d)`]: String(recent.length),
      ...(interesting.length ? { "Notable": interesting.slice(0, 2).map((i) => i.title.slice(0, 70)).join(" · ") } : {}),
    };

    const state: Record<string, string> = {};
    for (const i of classed) state[`seen:${hash(i.link)}`] = i.type;
    const prior = dbGetDomainState(domain, "news");
    const signals: SignalDraft[] = [];
    if (prior.size > 0) {
      let n = 0;
      for (const i of interesting) {
        const key = `seen:${hash(i.link)}`;
        if (prior.has(key)) continue;
        if (++n > MAX_SIGNALS) break;
        const t = new Date(i.date).getTime();
        signals.push({
          dedupKey: `news:${domain}:${hash(i.link)}`, type: i.type,
          title: i.title.slice(0, 140), company, url: i.link,
          observedAt: isFinite(t) ? new Date(t).toISOString() : null,
          detail: { source: i.source || null, class: i.type },
        });
      }
    }
    if (!ctx.readonly) dbReplaceDomainState(domain, "news", state); // readonly probe: don't consume the diff baseline
    return { facts, signals };
  },
};
