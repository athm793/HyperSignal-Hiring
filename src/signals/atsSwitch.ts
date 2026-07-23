// ATS detection + switch signal — nearly free: the app ALREADY probes every watched domain for
// Greenhouse/Lever/Ashby boards (src/sources/ats.ts, cached in ats_boards). This producer surfaces
// the current vendor(s) as facts and turns a vendor-set CHANGE into an ats-switched signal —
// a company moving ATS (e.g. Lever → Ashby) is re-tooling its hiring stack (growth / new budget).
import { discoverAndCacheAts } from "../sources/ats.ts";
import { dbGetDomainState, dbReplaceDomainState } from "../db.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

export const atsSwitchProducer: SignalProducer = {
  key: "ats",
  label: "ATS in use",
  description: "Which applicant-tracking system (Greenhouse/Lever/Ashby) the company runs — and an alert when it switches.",
  async check(domain, ctx): Promise<ProducerResult> {
    if (ctx.stop?.()) return { facts: {}, signals: [] };
    const boards = await discoverAndCacheAts(domain); // cached probe (positive 24h / negative 7d TTL)
    const state: Record<string, string> = {};
    for (const b of boards) state[b.vendor] = b.slug;
    const facts: Record<string, string> = {
      "ATS": boards.length ? boards.map((b) => `${b.vendor} (${b.slug})`).join(", ") : "none detected",
    };
    const prior = dbGetDomainState(domain, "ats");
    const signals: SignalDraft[] = [];
    if (prior.size > 0) { // baseline exists → diff the vendor set ("none" sentinel = a probed empty state)
      const before = [...prior.keys()].filter((k) => k !== "none").sort().join(",");
      const after = Object.keys(state).sort().join(",");
      // Only a real vendor-set change signals; probing noise (same vendors, new slug) stays quiet.
      if (before !== after && (before || after)) {
        signals.push({
          dedupKey: `ats-switched:${domain}:${after || "none"}`, type: "ats-switched",
          title: `ATS changed: ${before || "none"} → ${after || "none"}`,
          detail: { from: before || null, to: after || null, boards: state },
        });
      }
    }
    // "none found" is real state too (so a LATER adoption of an ATS diffs against it) — but only
    // once a probe actually ran; discoverAndCacheAts caching makes this cheap either way.
    dbReplaceDomainState(domain, "ats", Object.keys(state).length ? state : { none: "1" });
    return { facts, signals };
  },
};
