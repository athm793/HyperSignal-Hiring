// RefereeAI (refereeai.us/search) — scans company career pages, US-focused, links
// straight to the employer ATS. It paginates via a clean URL:
//   /search?search=<q>&page=N&sort=recent   (~10 results/page)
// so we navigate each page directly and accumulate until exhausted. Server-rendered
// cards (no clean JSON XHR). Card pattern lines: [ title, "Mark as applied",
//   "8 hours ago", "Company•Location", description, ... ].
import { withPage, jitter } from "./browser.ts";
import { makeJob } from "../normalize.ts";
import type { RawJob, SourceConfig } from "../types.ts";

function agoToISO(lines: string[]): string | null {
  const line = lines.find((l) => /\bago\b/.test(l));
  const m = line?.match(/(\d+)\s+(minute|hour|day|week|month)s?\s+ago/i);
  if (!m) return null;
  const n = Number(m[1]); const u = m[2]!.toLowerCase();
  const ms = u === "minute" ? 60e3 : u === "hour" ? 3600e3 : u === "day" ? 86400e3 : u === "week" ? 604800e3 : 2592000e3;
  return new Date(Date.now() - n * ms).toISOString();
}

/** type: refereeai — { query, maxPages?, enabled? } */
export async function refereeAiAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const query = String(cfg.query ?? "").trim();
  const maxPages = Math.max(1, Number(cfg.maxPages ?? 30)); // ~10/page; 30 ≈ 300 results

  return withPage({ site: "refereeai", timeoutMs: 45000 }, async (page) => {
    const collected = new Map<string, string[]>();
    for (let n = 1; n <= maxPages; n++) {
      await page.goto(`https://www.refereeai.us/search?search=${encodeURIComponent(query)}&page=${n}&sort=recent`, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(n === 1 ? 5500 : 3500); // SPA renders results after hydration

      const batch = await page.evaluate(() => {
        const out: { href: string; lines: string[] }[] = [];
        const seen = new Set<string>();
        for (const a of Array.from(document.querySelectorAll('a[href^="http"]'))) {
          const href = a.getAttribute("href") || "";
          if (!href || /refereeai|twitter|x\.com|linkedin\.com\/(company|in)|discord|facebook|instagram|mailto/i.test(href)) continue;
          if (seen.has(href)) continue;
          seen.add(href);
          let el: HTMLElement = a as HTMLElement;
          for (let i = 0; i < 6 && el.parentElement; i++) { el = el.parentElement; if ((el.innerText || "").includes("•")) break; }
          const lines = (el.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
          if (!lines.some((l) => l.includes("•"))) continue; // not a job card
          out.push({ href, lines });
        }
        return out;
      });

      let fresh = 0;
      for (const { href, lines } of batch) if (!collected.has(href)) { collected.set(href, lines); fresh++; }
      if (fresh === 0) break; // no new cards → end of results
      await jitter(700, 1500);
    }

    const jobs = Array.from(collected, ([href, lines]) => {
      const coLine = lines.find((l) => l.includes("•")) || "";
      const [companyPart, ...locParts] = coLine.split("•");
      const title = (lines.find((l) => l !== "Mark as applied" && !l.includes("•") && !/\bago\b/.test(l)) || lines[0] || "(untitled)").trim();
      const location = locParts.join("•").trim() || null;
      return makeJob({
        source: "refereeai",
        externalId: href,
        title,
        company: companyPart?.trim() || null,
        location,
        url: href,
        remote: /remote|work from home|wfh/i.test(location ?? ""),
        postedAt: agoToISO(lines),
        raw: { href, lines },
      });
    }).filter((j) => j.title && j.title !== "(untitled)");

    console.log(`[refereeai] "${query}" → ${jobs.length} jobs`);
    return jobs;
  });
}
