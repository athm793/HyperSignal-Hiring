// SimplyHired (Indeed-owned, DataDome). Free best-effort: Playwright Firefox + a
// coherent fingerprint, hourly cadence, residential IP. Probed June 2026 → 200 OK,
// real cards. If it ever walls us, we detect it and return [] (never crash the cycle).
// Cards: [data-testid=searchSerpJob]; lines = [ title, "Company —Location",
//   salary, type, ... ]. Pagination follows the page's own opaque `cursor=` link.
import { withPage, jitter, looksBlocked } from "./browser.ts";
import { makeJob } from "../normalize.ts";
import type { RawJob, SourceConfig } from "../types.ts";

const BASE = "https://www.simplyhired.com";

/** type: simplyhired — { query, location?, maxPages?, enabled? } */
export async function simplyHiredAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const query = String(cfg.query ?? "").trim();
  const location = String(cfg.location ?? "").trim();
  const datePostedDays = cfg.datePostedDays ? Number(cfg.datePostedDays) : 0; // t= max age in days
  const maxPages = Math.max(1, Number(cfg.maxPages ?? 20)); // follow pages until no 'next' link (or this cap)

  return withPage({ engine: "firefox", site: "simplyhired", timeoutMs: 45000 }, async (page) => {
    let url = `${BASE}/search?q=${encodeURIComponent(query)}${location ? `&l=${encodeURIComponent(location)}` : ""}${datePostedDays ? `&t=${datePostedDays}` : ""}`;
    const all: RawJob[] = [];
    const seen = new Set<string>();

    for (let pageN = 1; pageN <= maxPages; pageN++) {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => null);
      await page.waitForTimeout(2500);
      const html = await page.content();
      if (looksBlocked(html, resp?.status())) {
        console.warn(`[simplyhired] "${query}" — blocked at page ${pageN} (DataDome) — returning ${all.length} so far`);
        break;
      }

      // SimplyHired paginates via numbered links: a[data-testid="paginationBlock{N}"].
      const { cards, next } = await page.evaluate((nextPage) => {
        const cards: { href: string; lines: string[] }[] = [];
        for (const el of Array.from(document.querySelectorAll("[data-testid=searchSerpJob]"))) {
          const a = el.querySelector('a[href*="/job/"]');
          const href = a?.getAttribute("href");
          if (!href) continue;
          cards.push({ href, lines: ((el as HTMLElement).innerText || "").split("\n").map((s) => s.trim()).filter(Boolean) });
        }
        const nextEl = document.querySelector(`a[data-testid="paginationBlock${nextPage}"]`) || document.querySelector('a[rel="next"], a[aria-label="Next"]');
        return { cards, next: nextEl?.getAttribute("href") || null };
      }, pageN + 1);
      console.log(`[simplyhired]   page ${pageN}: ${cards.length} cards`);

      for (const { href, lines } of cards) {
        if (seen.has(href)) continue;
        seen.add(href);
        const coLine = lines[1] || "";
        const [companyPart, ...locParts] = coLine.split("—");
        // strip a trailing star-rating that bleeds into the location (e.g. "Houston, TX1.4")
        const loc = (locParts.join("—").trim() || location).replace(/\s*\d+(?:\.\d+)?$/, "").trim();
        all.push(makeJob({
          source: "simplyhired",
          externalId: href,
          title: lines[0] || "(untitled)",
          company: companyPart?.trim() || null,
          location: loc || null,
          url: href.startsWith("http") ? href : BASE + href,
          remote: /\bremote\b|work from home/i.test(lines.join(" ")),
          postedAt: null,
          raw: { href, lines },
        }));
      }

      if (!next) break;
      url = next.startsWith("http") ? next : BASE + next;
      await jitter(2500, 5000); // human-like pause between pages
    }

    console.log(`[simplyhired] "${query}" → ${all.length} cards`);
    return all.filter((j) => j.title && j.title !== "(untitled)");
  });
}
