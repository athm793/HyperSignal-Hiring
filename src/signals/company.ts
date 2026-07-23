// Domain → company-name resolution for name-keyed producers (SEC EDGAR, news, WARN, app stores).
// Order: the jobs DB's own knowledge (most-seen company name on that domain) → the homepage <title>
// → the domain stem. Cached in-memory per process (names don't churn mid-run).
import { db } from "../db.ts";

const cache = new Map<string, string>();

const TITLE_JUNK = /\s*[|–—:·-]\s*(home|homepage|official site|welcome).*$/i;
function cleanTitle(t: string): string {
  let s = t.replace(/\s+/g, " ").trim();
  // "Acme — The revenue platform" → "Acme"; keep the part before the first separator when both halves exist
  const m = /^([^|–—·]{2,60}?)\s*[|–—·]\s+.{3,}$/.exec(s);
  if (m) s = m[1]!.trim();
  s = s.replace(TITLE_JUNK, "").trim();
  return s.length >= 2 && s.length <= 80 ? s : "";
}

export async function resolveCompanyName(domain: string): Promise<string> {
  const hit = cache.get(domain);
  if (hit) return hit;
  let name = "";
  // 1) our own jobs data — the most frequently-seen company string on this domain
  try {
    const r = db.prepare(
      "SELECT company, COUNT(*) c FROM raw_jobs WHERE domain = ? AND company IS NOT NULL AND company != '' GROUP BY company ORDER BY c DESC LIMIT 1",
    ).get(domain) as { company: string } | undefined;
    if (r?.company) name = r.company;
  } catch { /* fall through */ }
  // 2) homepage <title> (one polite fetch, 6s)
  if (!name) {
    try {
      const res = await fetch(`https://${domain}`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; HyperSignal/1.0)" },
        redirect: "follow", signal: AbortSignal.timeout(6000),
      });
      const html = (await res.text()).slice(0, 20000);
      const t = /<title[^>]*>([^<]{2,200})<\/title>/i.exec(html)?.[1];
      if (t) name = cleanTitle(t);
    } catch { /* fall through */ }
  }
  // 3) domain stem ("acme-corp.io" → "Acme Corp")
  if (!name) {
    name = domain.split(".")[0]!.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  cache.set(domain, name);
  return name;
}
