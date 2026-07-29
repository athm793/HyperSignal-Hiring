// SEC EDGAR filings — the funding signal, from the official FREE API (no key; SEC asks only for an
// identifying User-Agent). Two steps per domain:
//   1. company name → CIK via the stable browse-edgar company search (Atom XML)
//   2. CIK → recent filings via data.sec.gov/submissions/CIK##########.json
// Form D = they raised money (filed even when there's no press release). 8-K = material event.
// S-1/S-1/A = IPO prep. US filers only; the matched CIK + name land in the facts so a wrong
// name-match is visible, never silent. New filings (vs domain_state) → signals; first scan baseline.
import { dbGetDomainState, dbReplaceDomainState } from "../db.ts";
import { companyEntityMatches } from "./company.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const UA = "HyperSignal-Hiring/1.0 (athm793@gmail.com)"; // SEC fair-access policy: identify yourself
const SIGNAL_FORMS: Record<string, { type: string; label: string }> = {
  "D": { type: "funding-form-d", label: "Form D — raised capital" },
  "D/A": { type: "funding-form-d", label: "Form D/A — amended raise" },
  "8-K": { type: "filing-8k", label: "8-K — material event" },
  "S-1": { type: "filing-s1", label: "S-1 — IPO registration" },
  "S-1/A": { type: "filing-s1", label: "S-1/A — amended IPO registration" },
};
const RECENT_DAYS = 365; // facts window; signals additionally require post-baseline newness

interface FtsFiling { name: string; cik: string; form: string; date: string; accession: string }
/** Company name → recent filings of the interesting forms, via EDGAR's official full-text-search
 *  JSON API (efts.sec.gov — the same backend the EDGAR search UI uses; free, no key). One request
 *  returns entity name + CIK + form + date + accession per hit. (The older browse-edgar Atom output
 *  is broken for multi-company results — conformed names come back as Perl "ARRAY(0x…)" garbage.) */
async function ftsFilings(company: string): Promise<FtsFiling[]> {
  const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${company}"`)}&forms=D,8-K,S-1`;
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
  // THROW, don't return []. Collapsing a 429/5xx into an empty array made "SEC rate-limited us"
  // indistinguishable from "this company has never filed" — and EDGAR rate-limits aggressively.
  if (!res.ok) throw new Error(`EDGAR HTTP ${res.status}`);
  const data = await res.json() as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } };
  const out: FtsFiling[] = [];
  for (const h of data.hits?.hits ?? []) {
    const s = h._source ?? {};
    const display = (Array.isArray(s.display_names) ? s.display_names : []).map(String);
    // display_names look like "Notion Labs, Inc.  (CIK 0001781814)". The filer name and the company
    // name are both ENTITY names, so this is companyEntityMatches (prefix-anchored), NOT the free-text
    // whole-word matcher: that one accepted the filer "Pantera Opportunities Fund SP Stripe" for the
    // company "Stripe", and the feed reported a Pantera fund's Form D as Stripe raising money.
    const mine = display.find((d) => companyEntityMatches(company, d.replace(/\s*\(cik.*$/i, "").trim()));
    if (!mine) continue;
    const cik = /\(cik\s+(\d+)\)/i.exec(mine)?.[1] ?? "";
    const name = mine.replace(/\s*\(cik.*$/i, "").trim();
    const form = String((s.root_forms as string[] | undefined)?.[0] ?? s.form ?? "");
    const date = String(s.file_date ?? "");
    const accession = String(s.adsh ?? "");
    if (name && form && date && accession) out.push({ name, cik, form, date, accession });
  }
  return out;
}

export const edgarProducer: SignalProducer = {
  key: "edgar",
  label: "SEC filings (funding)",
  description: "Form D raises, 8-K events, S-1 IPO prep — from the official free SEC EDGAR API. US companies.",
  needsCompany: true,
  async check(domain, ctx): Promise<ProducerResult> {
    const company = (ctx.company ?? "").trim();
    if (!company) return { facts: { EDGAR: "no company name resolved" }, signals: [] };
    // A lookup that FAILED is not a company with no filings. Every other producer distinguishes
    // these two ("unavailable — will retry next scan" vs a real measurement); EDGAR reported both
    // as the definitive `no filings found`, so a rate-limited scan silently told the user a filer
    // had never raised. It also wrote that non-answer into the baseline, so the real filings would
    // later diff as brand new.
    let filings: FtsFiling[];
    try { filings = await ftsFilings(company); }
    catch (e) { return { facts: { EDGAR: `lookup unavailable (${(e as Error).message}) — will retry next scan` }, signals: [] }; }
    if (!filings.length) return { facts: { EDGAR: `no filings found for "${company}"` }, signals: [] };

    const now = Date.now();
    const interesting = filings
      .filter((f) => SIGNAL_FORMS[f.form])
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const recent = interesting.filter((f) => now - new Date(f.date).getTime() <= RECENT_DAYS * 86400e3);

    const filer = interesting[0] ?? filings[0]!; // filings is non-empty (checked above); interesting may be empty
    const facts: Record<string, string> = {
      "SEC filer": `${filer.name}${filer.cik ? ` (CIK ${filer.cik})` : ""}`,
      "Recent filings": recent.length ? recent.slice(0, 4).map((f) => `${f.form} ${f.date}`).join(", ") : "none of interest in 12mo",
    };
    const lastD = interesting.find((f) => f.form.startsWith("D"));
    if (lastD) facts["Last raise (Form D)"] = lastD.date;

    // State = the accession numbers we've seen; NEW recent ones (post-baseline) become signals.
    //
    // `_v` is a SENTINEL and it is load-bearing, for the same reason it is in news.ts and gdelt.ts:
    // dbReplaceDomainState DELETES every key for the (domain, producer) when handed an empty object.
    // This state was `{cik?} + filed:<accession> for RECENT filings only`, so it is empty whenever a
    // company has no filing of interest inside the 365-day window AND the CIK regex at :44 missed —
    // and cik is parsed out of a display string with `?? ""`, so a format change makes it miss.
    // An empty write wipes the baseline; the next scan then sees prior.size === 0, treats itself as a
    // first scan, and silently swallows the company's next real filing. It would keep doing that on
    // every subsequent scan, because the conditions that emptied the state do not change.
    //
    // Measured on the audit snapshot: 31 of 45 EDGAR-covered companies (69%) currently hold a
    // cik-ONLY baseline — nothing but that regex standing between them and a permanently silent
    // producer. CIK parses for all 45 today, so this is latent, not firing. The sentinel removes the
    // dependency entirely rather than leaving it to a regex.
    const state: Record<string, string> = { _v: "1", ...(filer.cik ? { cik: filer.cik } : {}) };
    for (const f of recent) state[`filed:${f.accession}`] = f.form;
    const prior = dbGetDomainState(domain, "edgar");
    const signals: SignalDraft[] = [];
    if (prior.size > 0) {
      for (const f of recent) {
        if (prior.has(`filed:${f.accession}`)) continue;
        const meta = SIGNAL_FORMS[f.form]!;
        // Deep link straight to THIS filing's document index (cik as int, accession without dashes);
        // fall back to the filer's filing list when the accession is missing.
        const acc = (f.accession || "").replace(/[^0-9-]/g, "");
        const url = f.cik && acc
          ? `https://www.sec.gov/Archives/edgar/data/${Number(f.cik)}/${acc.replace(/-/g, "")}/${acc}-index.htm`
          : f.cik ? `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${f.cik}&type=${encodeURIComponent(f.form)}&dateb=&owner=include&count=10` : null;
        signals.push({
          dedupKey: `${meta.type}:${domain}:${f.accession}`, type: meta.type,
          title: `${meta.label} — filed ${f.date}`, company: f.name, observedAt: f.date,
          url,
          detail: { form: f.form, date: f.date, accession: f.accession, cik: f.cik || null },
        });
      }
    }
    if (!ctx.readonly) dbReplaceDomainState(domain, "edgar", state); // readonly probe: don't consume the diff baseline
    return { facts, signals,
      flag: { hit: recent.length > 0, summary: recent.length ? `Recent SEC filing: ${recent[0]!.form} ${recent[0]!.date}` : "No recent SEC filings of interest" } };
  },
};
