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

/** Public Ad Library search URL for a company — also emitted as each signal's source link. */
const adLibraryUrl = (company: string) =>
  `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${encodeURIComponent(`"${company}"`)}&search_type=keyword_unordered&media_type=all`;

/** Load the public search page for the company and read the active-ad picture from the rendered DOM. */
async function adLibraryCount(company: string): Promise<{ count: number | null; note: string }> {
  const url = adLibraryUrl(company);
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
      const n = Number(prior.get("active") ?? 0);
      return { facts: { "Meta ads": `${n} active (checked <${TTL_HOURS}h ago)` }, signals: [],
        flag: { hit: n > 0, summary: n > 0 ? `${n} active Meta ads` : "no active Meta ads" } };
    }

    let result: { count: number | null; note: string };
    try { result = await serial(() => adLibraryCount(company)); }
    catch (e) { return { facts: { "Meta ads": `unavailable (${(e as Error).message.split("\n")[0]!.slice(0, 40)})` }, signals: [] }; }
    if (result.count == null) {
      // Page shape changed / wall — report honestly, leave state untouched (no fake stop signals).
      return { facts: { "Meta ads": `unavailable (${result.note})` }, signals: [] };
    }

    // The current active-ad count is a real measurement — that's the reliable value, shown as a fact.
    const facts: Record<string, string> = {
      "Meta ads": result.count > 0 ? `${result.count} active (US)` : "none active (US)",
    };

    // Transition signals only fire on a CONFIRMED change of on/off state — never on a single reading.
    // "off" only counts once we've seen 0 on two consecutive checks, so a flaky/partial "0 results"
    // render (or the very first scan) can never masquerade as "they had none, now they started". We
    // track the ESTABLISHED status and emit only when it genuinely flips.
    const curStatus = result.count > 0 ? "on" : "off";
    const priorStatus = prior.get("status");
    const priorConfirm = Number(prior.get("confirm") ?? 0);
    const priorEstablished = prior.get("established"); // "on" | "off" | undefined (not yet established)
    const confirm = curStatus === priorStatus ? priorConfirm + 1 : 1;
    const established = confirm >= 2 ? curStatus : (priorEstablished ?? "");
    const state: Record<string, string> = {
      _checked: new Date().toISOString(), active: String(result.count),
      status: curStatus, confirm: String(confirm), established,
    };
    const signals: SignalDraft[] = [];
    if (priorEstablished && established && established !== priorEstablished) {
      const month = new Date().toISOString().slice(0, 7);
      if (established === "on") {
        signals.push({
          dedupKey: `ads-started:${domain}:${month}`, type: "ads-started",
          title: `Now running Meta ads (${result.count} active) — none at the previous checks`, company,
          url: adLibraryUrl(company), detail: { active: result.count },
        });
      } else {
        signals.push({
          dedupKey: `ads-stopped:${domain}:${month}`, type: "ads-stopped",
          title: `No active Meta ads — was running some at the previous checks`, company,
          url: adLibraryUrl(company), detail: { active: 0 },
        });
      }
    }
    if (!ctx.readonly) dbReplaceDomainState(domain, "ads", state); // readonly probe: don't consume the diff baseline
    return { facts, signals,
      flag: { hit: result.count > 0, summary: result.count > 0 ? `${result.count} active Meta ads (US)` : "no active Meta ads" } };
  },
};
