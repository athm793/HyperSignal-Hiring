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

// Regional Google News editions queried in parallel — surfaces region-exclusive stories (a UK company's
// funding often only makes the UK edition). English editions only, so the CLASSES regexes stay valid.
const EDITIONS = [
  { gl: "US", hl: "en-US", ceid: "US:en" },
  { gl: "GB", hl: "en-GB", ceid: "GB:en" },
  { gl: "IN", hl: "en-IN", ceid: "IN:en" },
  { gl: "AU", hl: "en-AU", ceid: "AU:en" },
];
// Cross-edition story key: the same story carries a DIFFERENT Google link per edition, so dedupe by
// normalized title too — lowercase, drop the trailing " - Source" suffix, strip non-alphanumerics.
export const normTitleKey = (title: string): string =>
  title.toLowerCase().replace(/\s+-\s+[^-]{2,60}$/, "").replace(/[^a-z0-9]+/g, " ").trim();

const CLASSES: Array<[string, RegExp]> = [
  ["news-leadership", /\b(appoints?|names?( \w+)? as|hires?|joins as|new (ceo|cfo|cmo|cro|coo|cto|chief \w+|vp |president)|promotes?|steps? down|departs?|resigns?)\b/i],
  ["news-layoffs", /\b(lay ?offs?|job cuts?|cuts \d+|restructur\w+|downsiz\w+|workforce reduction)\b/i],
  ["news-funding", /\b(raises? \$|raises? \d+|series [a-e]\b|seed round|funding round|secures? \$|valuation)\b/i],
  // Two regexes, not one: everything here is case-INSENSITIVE except "launches in <Country>", whose
  // capital letter is the whole heuristic (it separates "launches in Germany" from "launches in beta").
  // They used to share one case-sensitive class, so "Expands" at the start of a headline never matched.
  ["news-expansion", /\b(expands?|expansion|opens? (a )?(new )?(office|hq|headquarters|facility|plant)|enters? the \w+ market)\b/i],
  ["news-expansion", /\blaunches? in [A-Z]/],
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
    // All editions in parallel; tolerate individual failures — only bail when EVERY edition fails.
    const fetchEdition = async (ed: (typeof EDITIONS)[number]): Promise<NewsItem[]> => {
      const res = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${company}"`)}&hl=${ed.hl}&gl=${ed.gl}&ceid=${ed.ceid}`, {
        headers: { "User-Agent": UA }, signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseRss(await res.text());
    };
    const settled = await Promise.allSettled(EDITIONS.map(fetchEdition));
    const okBatches = settled.filter((s): s is PromiseFulfilledResult<NewsItem[]> => s.status === "fulfilled");
    if (!okBatches.length) {
      return { facts: { News: "feed unavailable — will retry next scan" }, signals: [] }; // state untouched
    }
    // Merge + dedupe across editions (link hash primary, normalized title secondary). EDITIONS order is
    // preserved by allSettled, so the US variant of a syndicated story is the canonical survivor.
    const seenLink = new Set<string>(), seenTitle = new Set<string>();
    const items: NewsItem[] = [];
    for (const batch of okBatches) for (const i of batch.value) {
      const lk = hash(i.link), tk = hash(normTitleKey(i.title));
      if (seenLink.has(lk) || seenTitle.has(tk)) continue;
      seenLink.add(lk); seenTitle.add(tk); items.push(i);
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

    // Facts LIST the actual classified headlines (title + link — the UI linkifies), not just a count.
    const facts: Record<string, string> = { [`News (${WINDOW_DAYS}d)`]: String(recent.length) };
    interesting.slice(0, 5).forEach((i, n) => {
      const cls = i.type.replace(/^news-/, "");
      facts[`${n + 1}. ${cls[0]!.toUpperCase() + cls.slice(1)}`] = `${i.title.slice(0, 110)} ${i.link}`;
    });

    const state: Record<string, string> = { _v: "2" };
    for (const i of classed) { state[`seen:${hash(i.link)}`] = i.type; state[`t:${hash(normTitleKey(i.title))}`] = i.type; }
    const prior = dbGetDomainState(domain, "news");
    // v1→v2 upgrade: an old baseline only holds US link hashes, so every GB/IN/AU item would read as
    // "new" and flood the feed. Re-baseline silently for one scan (same cost as any first scan).
    const upgrading = prior.size > 0 && !prior.has("_v");
    const signals: SignalDraft[] = [];
    const draft = (i: (typeof interesting)[number], dedupKey: string): SignalDraft => {
      const t = new Date(i.date).getTime();
      return { dedupKey, type: i.type, title: i.title.slice(0, 140), company, url: i.link,
        observedAt: isFinite(t) ? new Date(t).toISOString() : null,
        detail: { source: i.source || null, class: i.type } };
    };
    if (ctx.snapshot) {
      // One-off CHECK: a snapshot of what's true now — emit the current classified items themselves
      // (check-scoped "newsnap:" keys so a later watchlist diff of the same story is never blocked).
      for (const i of interesting.slice(0, MAX_SIGNALS)) signals.push(draft(i, `newsnap:${domain}:${hash(i.link)}`));
    } else if (prior.size > 0 && !upgrading) {
      let n = 0;
      for (const i of interesting) {
        if (prior.has(`seen:${hash(i.link)}`) || prior.has(`t:${hash(normTitleKey(i.title))}`)) continue;
        if (++n > MAX_SIGNALS) break;
        signals.push(draft(i, `news:${domain}:${hash(i.link)}`));
      }
    }
    if (!ctx.readonly) dbReplaceDomainState(domain, "news", state); // readonly probe: don't consume the diff baseline
    return { facts, signals };
  },
};
