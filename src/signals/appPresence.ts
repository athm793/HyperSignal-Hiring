// App presence — does the company ship a mobile app, and is it alive?
//   • iOS via Apple's official FREE iTunes Search API (no key): app + seller match, last-update date.
//   • Android via a public Google Play search-page probe (best-effort; fail-soft).
// Facts = current apps + freshness; diffs → app-published (a new app appearing after baseline) and
// app-stale (>18 months without an update — a dying app is a signal too, month-bucketed dedup).
import { dbGetDomainState, dbReplaceDomainState } from "../db.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const STALE_MONTHS = 18;
const UA = "Mozilla/5.0 (compatible; HyperSignal/1.0)";
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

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

    // iOS — iTunes Search API (match seller or app name against the company)
    try {
      const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(company)}&entity=software&limit=10`, {
        headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const data = await res.json() as { results?: Array<{ trackId: number; trackName: string; sellerName: string; currentVersionReleaseDate?: string; trackViewUrl?: string }> };
        const hit = (data.results ?? []).find((r) => norm(r.sellerName).includes(q) || q.includes(norm(r.sellerName)) || norm(r.trackName).startsWith(q));
        measured.ios = true; // res.ok + parsed → a definitive iOS answer (hit or genuinely none)
        if (hit) {
          const updated = hit.currentVersionReleaseDate ? hit.currentVersionReleaseDate.slice(0, 10) : null;
          facts["iOS app"] = hit.trackName + (updated ? ` (updated ${updated})` : "");
          state["ios"] = String(hit.trackId);
          if (updated) state["iosUpdated"] = updated;
          if (hit.trackViewUrl) state["iosUrl"] = hit.trackViewUrl;
        } else facts["iOS app"] = "none found";
      }
    } catch { facts["iOS app"] = "lookup failed"; }

    // Android — public Play search page; a result linking an /store/apps/details page that mentions
    // the company name counts. Pure best-effort: any failure is silence, never an error.
    try {
      const res = await fetch(`https://play.google.com/store/search?q=${encodeURIComponent(company)}&c=apps&hl=en`, {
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
          measured.android = true;
          const cq = company.toLowerCase();
          const hit = /\/store\/apps\/details\?id=/.test(html) && labels.some((l) => l.includes(cq));
          if (hit) { facts["Android app"] = "found on Google Play"; state["android"] = "1"; }
          else facts["Android app"] = "none found";
        }
      }
    } catch { /* Play is scrape-hostile at times — silence, iOS still stands */ }

    const prior = dbGetDomainState(domain, "apps");
    // Carry a platform's PRIOR state forward when we couldn't measure it this scan — otherwise a failed
    // lookup wipes the row and the next successful scan false-fires "app-published". Only a definitive
    // measurement is allowed to change (or clear) a platform's stored state. The per-platform "checked"
    // marker (_ck:<plat>) is carried too, so we remember we'd definitively measured that platform.
    if (!measured.ios) for (const k of ["ios", "iosUpdated", "iosUrl", "_ck:ios"]) { const v = prior.get(k); if (v != null) state[k] = v; }
    if (!measured.android) for (const k of ["android", "_ck:android"]) { const v = prior.get(k); if (v != null) state[k] = v; }
    const signals: SignalDraft[] = [];
    if (prior.size > 0) {
      for (const plat of ["ios", "android"] as const) {
        // Fire "published" only if THIS platform was definitively measured before (so its prior absence
        // was real). A global baseline marker would false-fire when a platform's first-ever successful
        // read lands after an earlier scan where only the OTHER platform was measurable.
        if (state[plat] && prior.has(`_ck:${plat}`) && !prior.has(plat)) {
          signals.push({
            dedupKey: `app-published:${domain}:${plat}`, type: "app-published",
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
    if (!ctx.readonly && Object.keys(state).length) dbReplaceDomainState(domain, "apps", state); // readonly probe: don't consume the diff baseline
    // Flag only when we definitively measured at least one platform this scan (else leave the prior).
    const flag = (measured.ios || measured.android)
      ? (() => { const p = [state["ios"] ? "iOS" : "", state["android"] ? "Android" : ""].filter(Boolean);
                 return { hit: p.length > 0, summary: p.length ? `Has ${p.join(" + ")} app` : "No mobile app found" }; })()
      : undefined;
    return { facts, signals, flag };
  },
};
