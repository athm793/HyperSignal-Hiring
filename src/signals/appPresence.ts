// App presence — does the company ship a mobile app, and is it alive?
//   • iOS via Apple's official FREE iTunes Search API (no key): app + seller match, last-update date.
//   • Android via a public Google Play search-page probe (best-effort; fail-soft).
// Facts = current apps + freshness; diffs → app-published (a new app appearing after baseline) and
// app-stale (>18 months without an update — a dying app is a signal too, month-bucketed dedup).
import { dbGetDomainState, dbReplaceDomainState, dbDomainCountries } from "../db.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const STALE_MONTHS = 18;
const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0)";
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Storefronts to search for one company: its own countries (ccTLD + job locations) first, then US.
 *  Both stores are per-country catalogues — a German-only app is simply absent from the US
 *  storefront, and searching only US recorded that as "no app". Capped at 3 so a check stays cheap. */
function storefronts(domain: string, company: string): { fronts: string[]; hinted: boolean } {
  const hints = dbDomainCountries(domain, company);
  const fronts = [...new Set([...hints, "US"])].slice(0, 3);
  return { fronts, hinted: hints.length > 0 };
}

export const appPresenceProducer: SignalProducer = {
  key: "apps",
  label: "Mobile app presence",
  description: "Ships an iOS/Android app? Last updated when? Official free Apple API + a public Play probe.",
  needsCompany: true,
  async check(domain, ctx): Promise<ProducerResult> {
    const company = (ctx.company ?? "").trim();
    if (!company) return { facts: { Apps: "no company name resolved" }, signals: [] };
    const facts: Record<string, string> = {};
    const state: Record<string, string> = {};
    const measured = { ios: false, android: false }; // did we get a DEFINITIVE answer this scan?
    const q = norm(company);
    const { fronts, hinted } = storefronts(domain, company);

    // iOS — iTunes Search API, across the company's own storefronts (match seller or app name)
    try {
      type ItunesApp = { trackId: number; trackName: string; sellerName: string; currentVersionReleaseDate?: string; trackViewUrl?: string };
      let hit: ItunesApp | undefined;
      let anyOk = false;
      for (const cc of fronts) {
        const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(company)}&entity=software&country=${cc}&limit=10`, {
          headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) continue;
        anyOk = true;
        const data = await res.json() as { results?: ItunesApp[] };
        hit = (data.results ?? []).find((r) => norm(r.sellerName).includes(q) || q.includes(norm(r.sellerName)) || norm(r.trackName).startsWith(q));
        if (hit) break; // found in one storefront — no need to try the rest
      }
      if (anyOk) {
        // Definitive only if we FOUND one, or we actually searched a storefront this company belongs
        // to. Otherwise "not in the US store" says nothing about a company we can't place — leaving
        // measured.ios false keeps the prior state and reports nothing (the indeterminate contract).
        measured.ios = !!hit || hinted;
        if (hit) {
          const updated = hit.currentVersionReleaseDate ? hit.currentVersionReleaseDate.slice(0, 10) : null;
          facts["iOS app"] = hit.trackName + (updated ? ` (updated ${updated})` : "");
          state["ios"] = String(hit.trackId);
          if (updated) state["iosUpdated"] = updated;
          if (hit.trackViewUrl) state["iosUrl"] = hit.trackViewUrl;
        } else facts["iOS app"] = hinted ? `none in the ${fronts.join("/")} App Store` : "none in the US App Store — this company's region is unknown, so other stores weren't checked";
      }
    } catch { facts["iOS app"] = "lookup failed"; }

    // Android — public Play search page; a result linking an /store/apps/details page that mentions
    // the company name counts. Pure best-effort: any failure is silence, never an error.
    try {
      // gl = the storefront to search, same reasoning as the App Store above.
      const res = await fetch(`https://play.google.com/store/search?q=${encodeURIComponent(company)}&c=apps&hl=en&gl=${fronts[0]}`, {
        headers: { "User-Agent": UA, "Accept-Language": "en" }, signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const html = await res.text();
        // The search page echoes the query back (input value, title), so "name appears in HTML" is
        // meaningless. Require the company name inside an app-card aria-label — Play renders result
        // cards with the app/developer name in aria-label even in the no-JS payload. No labels at
        // all → the page shape changed → report nothing rather than guess.
        const labels = [...html.matchAll(/aria-label="([^"]{2,120})"/g)].map((m) => m[1]!.toLowerCase());
        if (labels.length) { // no labels at all = page shape changed → NOT a definitive answer
          const cq = company.toLowerCase();
          const hit = /\/store\/apps\/details\?id=/.test(html) && labels.some((l) => l.includes(cq));
          measured.android = hit || hinted; // same rule as iOS: a miss in a store they may not use proves nothing
          if (hit) { facts["Android app"] = "found on Google Play"; state["android"] = "1"; }
          else facts["Android app"] = hinted ? `none on Google Play (${fronts[0]})` : "none on Google Play (US) — this company's region is unknown, so other stores weren't checked";
        }
      }
    } catch { /* Play is scrape-hostile at times — silence, iOS still stands */ }

    const prior = dbGetDomainState(domain, "apps");
    // Which storefronts this scan actually looked in. This USED to be US-only; widening it to the
    // company's own countries means an app that was always there, just invisible to the US store,
    // suddenly appears — and "appeared since last time" is exactly what app-published fires on. So
    // a baseline measured under a different storefront set is not comparable: record the scope and
    // suppress the transition for one scan while the new basis is established. (adActivity got this
    // guard in the same commit that widened the ads search; app presence did not.)
    const scope = fronts.join(",");
    const sameScope = prior.get("_fronts") === scope;
    // Carry a platform's PRIOR state forward when we couldn't measure it this scan — otherwise a failed
    // lookup wipes the row and the next successful scan false-fires "app-published". Only a definitive
    // measurement is allowed to change (or clear) a platform's stored state. The per-platform "checked"
    // marker (_ck:<plat>) is carried too, so we remember we'd definitively measured that platform.
    if (!measured.ios) for (const k of ["ios", "iosUpdated", "iosUrl", "_ck:ios"]) { const v = prior.get(k); if (v != null) state[k] = v; }
    if (!measured.android) for (const k of ["android", "_ck:android"]) { const v = prior.get(k); if (v != null) state[k] = v; }
    // The scan-level markers are only re-written when something WAS measured, so a scan that measured
    // nothing must carry them or dbReplaceDomainState drops them — losing _fronts would then look
    // like a scope change and re-baseline for no reason, and losing _checked would forget we had ever
    // established a real "they had no apps".
    if (!measured.ios && !measured.android) {
      for (const k of ["_checked", "_fronts"]) { const v = prior.get(k); if (v != null) state[k] = v; }
    }
    const signals: SignalDraft[] = [];
    if (prior.size > 0) {
      for (const plat of ["ios", "android"] as const) {
        // Fire "published" only if THIS platform was definitively measured before (so its prior absence
        // was real). A global baseline marker would false-fire when a platform's first-ever successful
        // read lands after an earlier scan where only the OTHER platform was measurable.
        if (state[plat] && prior.has(`_ck:${plat}`) && !prior.has(plat) && sameScope) {
          signals.push({
            // Month suffix: an app that is delisted and later republished is a real event, and keyed
            // on (domain, platform) alone it could only ever fire once in the app's lifetime (dedup is
            // permanent, signals are never purged). Same trap atsSwitch.ts:41 documents; `app-stale`
            // below already carried a month. Gated by the presence diff above, so a listed app that
            // stays listed cannot re-fire.
            dedupKey: `app-published:${domain}:${plat}:${new Date().toISOString().slice(0, 7)}`, type: "app-published",
            title: `Published ${plat === "ios" ? "an iOS" : "an Android"} app${plat === "ios" && facts["iOS app"] ? `: ${facts["iOS app"]}` : ""}`,
            company, url: state["iosUrl"] ?? null, detail: { platform: plat },
          });
        }
      }
    }
    // Staleness fires regardless of baseline (it's computed state, like velocity) — month-bucketed.
    if (state["iosUpdated"]) {
      const ageMo = (Date.now() - new Date(state["iosUpdated"]).getTime()) / (30 * 86400e3);
      if (ageMo > STALE_MONTHS) {
        signals.push({
          dedupKey: `app-stale:${domain}:${new Date().toISOString().slice(0, 7)}`, type: "app-stale",
          title: `iOS app hasn't been updated since ${state["iosUpdated"]} (${Math.round(ageMo)}mo)`,
          company, url: state["iosUrl"] ?? null, detail: { lastUpdated: state["iosUpdated"] },
        });
      }
    }
    // Record a baseline marker whenever we got a definitive answer (even "no apps"), so a LATER
    // publish can diff against a real "they had none" — without it, first-ever app = silent forever.
    // Per-platform markers gate app-published so a platform only signals once WE'VE actually measured it.
    if (measured.ios || measured.android) state["_checked"] = new Date().toISOString().slice(0, 10);
    if (measured.ios) state["_ck:ios"] = "1";
    if (measured.android) state["_ck:android"] = "1";
    if (measured.ios || measured.android) state["_fronts"] = scope; // the basis this baseline was measured on
    if (!ctx.readonly && Object.keys(state).length) dbReplaceDomainState(domain, "apps", state); // readonly probe: don't consume the diff baseline
    // Flag only when we definitively measured at least one platform this scan (else leave the prior).
    const flag = (measured.ios || measured.android)
      ? (() => { const p = [state["ios"] ? "iOS" : "", state["android"] ? "Android" : ""].filter(Boolean);
                 return { hit: p.length > 0, summary: p.length ? `Has ${p.join(" + ")} app` : "No mobile app found" }; })()
      : undefined;
    return { facts, signals, flag };
  },
};
