// Meta ad activity — is the company running ads right now? Source: the PUBLIC Ad Library page
// (facebook.com/ads/library — viewable without any account; the technique OSS scrapers use).
// A plain HTTP fetch gets a 403, so this rides the app's existing fingerprinted Playwright stack
// (src/sources/browser.ts) exactly like the hiring.cafe browser lane: real fingerprint, own
// residential IP, strictly serial, fail-soft — any failure reports "unavailable" and never breaks
// a run or touches stored state. Diffs → ads-started / ads-stopped.
import { runPage } from "../sources/browser.ts";
import { dbGetDomainState, dbReplaceDomainState } from "../db.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const TTL_HOURS = 12;        // a browser session per domain is heavy — don't re-check within the window
const PAGE_TIMEOUT = 30000;

// Strictly serial: one Ad Library browser session at a time (politeness + the pool is shared
// with hiring.cafe fallbacks).
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(task: () => Promise<T>): Promise<T> => {
  const r = queue.then(task, task);
  queue = r.then(() => {}, () => {});
  return r as Promise<T>;
};

/** Load the public search page for the company and read the active-ad picture from the rendered DOM. */
async function adLibraryCount(company: string): Promise<{ count: number | null; note: string }> {
  const url = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${encodeURIComponent(`"${company}"`)}&search_type=keyword_unordered&media_type=all`;
  return runPage({ site: "metaads", timeoutMs: PAGE_TIMEOUT }, async (page) => {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT });
    await page.waitForTimeout(4500); // results hydrate client-side
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    // "~1,234 results" / "1,234 results" — the count header. "0 results" renders as "No ads match".
    const m = /[~≈]?\s*([\d,.]+)\s+results?/i.exec(text);
    if (m) return { count: Number(m[1]!.replace(/[,.]/g, "")), note: "result header" };
    if (/no ads match|no results found/i.test(text)) return { count: 0, note: "explicit empty" };
    // Fallback: count ad cards via Library-ID markers in the DOM text.
    const ids = (text.match(/Library ID:?\s*\d+/gi) ?? []).length;
    if (ids > 0) return { count: ids, note: "card count (page 1 — lower bound)" };
    if (/log in|create new account/i.test(text) && text.length < 2000) return { count: null, note: "login wall" };
    return { count: null, note: "unrecognized page" };
  });
}

export const adActivityProducer: SignalProducer = {
  key: "ads",
  label: "Meta ad activity",
  description: "Is the company running Facebook/Instagram ads right now? Public Ad Library page, no account. Slower (real browser).",
  needsCompany: true,
  async check(domain, ctx): Promise<ProducerResult> {
    const company = (ctx.company ?? "").trim();
    if (!company) return { facts: { "Meta ads": "no company name resolved" }, signals: [] };
    if (ctx.stop?.()) return { facts: {}, signals: [] };

    const prior = dbGetDomainState(domain, "ads");
    const checkedAt = prior.get("_checked");
    if (checkedAt && Date.now() - new Date(checkedAt).getTime() < TTL_HOURS * 3600e3) {
      const n = prior.get("active") ?? "?";
      return { facts: { "Meta ads": `${n} active (checked <${TTL_HOURS}h ago)` }, signals: [] };
    }

    let result: { count: number | null; note: string };
    try { result = await serial(() => adLibraryCount(company)); }
    catch (e) { return { facts: { "Meta ads": `unavailable (${(e as Error).message.split("\n")[0]!.slice(0, 40)})` }, signals: [] }; }
    if (result.count == null) {
      // Page shape changed / wall — report honestly, leave state untouched (no fake stop signals).
      return { facts: { "Meta ads": `unavailable (${result.note})` }, signals: [] };
    }

    const facts: Record<string, string> = {
      "Meta ads": result.count > 0 ? `${result.count} active (US)` : "none active (US)",
    };
    const state: Record<string, string> = { _checked: new Date().toISOString(), active: String(result.count) };
    const signals: SignalDraft[] = [];
    const before = prior.has("active") ? Number(prior.get("active")) : null;
    if (before != null) { // baseline exists → diff the on/off state (count wobble alone isn't a signal)
      const month = new Date().toISOString().slice(0, 7);
      if (before === 0 && result.count > 0) {
        signals.push({
          dedupKey: `ads-started:${domain}:${month}`, type: "ads-started",
          title: `Started running Meta ads (${result.count} active)`, company,
          detail: { active: result.count, was: before },
        });
      } else if (before > 0 && result.count === 0) {
        signals.push({
          dedupKey: `ads-stopped:${domain}:${month}`, type: "ads-stopped",
          title: `Stopped running Meta ads (was ${before})`, company,
          detail: { active: 0, was: before },
        });
      }
    }
    dbReplaceDomainState(domain, "ads", state);
    return { facts, signals };
  },
};
