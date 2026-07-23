// Hiring-velocity signals — derived ENTIRELY from the jobs already in the local DB (no fetching):
//   velocity-first-hire — the domain's first-ever posting in a function (first sales hire = new budget)
//   velocity-spike      — posting rate last 30d ≥ 3× the prior 30d (min 3 posts)
//   velocity-location   — a new job location appearing for a domain that has older history
//   velocity-repost     — the same role posted 3+ times (they can't fill it)
// Unlike the fetch-based producers there is no baseline suppression: these are computed from history
// and describe RECENT events by construction; dedup_key alone prevents refires.
import { db } from "../db.ts";
import type { SignalProducer, SignalDraft, ProducerResult } from "./types.ts";

const FUNCTIONS: Array<[string, RegExp]> = [
  ["sales", /\b(sales|account executive|sdr|bdr|business development|revenue)\b/i],
  ["marketing", /\b(marketing|growth|demand gen(eration)?|seo|content|brand|social media)\b/i],
  ["engineering", /\b(engineer|developer|devops|sre|architect|programmer)\b/i],
  ["hr", /\b(recruit(er|ing)?|talent|people ops|human resources|hr generalist)\b/i],
  ["support", /\b(support|customer success|customer service|help ?desk)\b/i],
  ["finance", /\b(finance|accountant|controller|bookkeep|payroll)\b/i],
];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const DAY = 86400e3;

export const velocityProducer: SignalProducer = {
  key: "velocity",
  label: "Hiring velocity",
  description: "First hire in a function, posting spikes, new locations, chronic reposts — from jobs already collected.",
  async check(domain): Promise<ProducerResult> {
    const rows = db.prepare(
      `SELECT title, location, status, COALESCE(posted_at, seen_at) AS at FROM raw_jobs WHERE domain = ?`,
    ).all(domain) as Array<{ title: string; location: string | null; status: string | null; at: string }>;
    if (!rows.length) return { facts: { "Jobs on record": "0" }, signals: [] };

    const now = Date.now();
    const ts = (s: string) => new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z").getTime();
    const open = rows.filter((r) => r.status !== "closed").length;
    const last30 = rows.filter((r) => now - ts(r.at) <= 30 * DAY);
    const prior30 = rows.filter((r) => { const a = now - ts(r.at); return a > 30 * DAY && a <= 60 * DAY; });
    const signals: SignalDraft[] = [];

    // Posting spike — month-bucketed dedup so a sustained surge can re-fire in a later month.
    if (last30.length >= 3 && last30.length >= 3 * Math.max(prior30.length, 1)) {
      const month = new Date().toISOString().slice(0, 7);
      signals.push({
        dedupKey: `velocity-spike:${domain}:${month}`, type: "velocity-spike",
        title: `Hiring spike: ${last30.length} roles posted in 30d (was ${prior30.length})`,
        detail: { last30: last30.length, prior30: prior30.length },
      });
    }

    // First-ever hire in a function — the whole function's earliest posting is within the last 30d.
    const fnHits: string[] = [];
    for (const [fn, re] of FUNCTIONS) {
      const inFn = rows.filter((r) => re.test(r.title));
      if (!inFn.length) continue;
      fnHits.push(fn);
      const earliest = Math.min(...inFn.map((r) => ts(r.at)));
      if (now - earliest <= 30 * DAY && rows.length > inFn.length) {
        signals.push({
          dedupKey: `velocity-first-hire:${domain}:${fn}`, type: "velocity-first-hire",
          title: `First ${fn} hire: "${inFn[0]!.title}"`,
          detail: { function: fn, title: inFn[0]!.title }, observedAt: new Date(earliest).toISOString(),
        });
      }
    }

    // New location — a location whose earliest posting is recent, while the domain has older history.
    const hasHistory = rows.some((r) => now - ts(r.at) > 30 * DAY);
    if (hasHistory) {
      const byLoc = new Map<string, number>();
      for (const r of rows) {
        const loc = (r.location ?? "").trim();
        if (!loc || /remote/i.test(loc)) continue;
        byLoc.set(loc, Math.min(byLoc.get(loc) ?? Infinity, ts(r.at)));
      }
      for (const [loc, earliest] of byLoc) {
        if (now - earliest <= 30 * DAY) {
          signals.push({
            dedupKey: `velocity-location:${domain}:${slug(loc)}`, type: "velocity-location",
            title: `New hiring location: ${loc}`, detail: { location: loc }, observedAt: new Date(earliest).toISOString(),
          });
        }
      }
    }

    // Chronic repost — same (normalized) title appearing 3+ times.
    const byTitle = new Map<string, number>();
    for (const r of rows) { const t = slug(r.title); byTitle.set(t, (byTitle.get(t) ?? 0) + 1); }
    for (const [t, n] of byTitle) {
      if (n >= 3) {
        const title = rows.find((r) => slug(r.title) === t)!.title;
        signals.push({
          dedupKey: `velocity-repost:${domain}:${t}`, type: "velocity-repost",
          title: `Reposted ${n}×: "${title}" — likely struggling to fill`, detail: { title, count: n },
        });
      }
    }

    return {
      facts: {
        "Jobs on record": String(rows.length),
        "Open roles": String(open),
        "Posted last 30d": String(last30.length),
        ...(fnHits.length ? { "Functions hiring": fnHits.join(", ") } : {}),
      },
      signals,
    };
  },
};
