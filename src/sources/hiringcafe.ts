// hiring.cafe — aggregates 46+ ATS platforms. Its REST API is locked (401/405),
// but the search results are server-rendered and reachable via a URL param:
//   https://hiring.cafe/?searchState={"searchQuery":"..."}  (URL-encoded JSON)
// Cloudflare does not block a real browser, so we navigate to the search URL and
// scrape the rendered cards. Card shape (per /job/ link container):
//   [ "1h", title, location, workplace, commitment, "Company<TICKER>: desc" ]
import { withPage, jitter } from "./browser.ts";
import { makeJob } from "../normalize.ts";
import type { RawJob, SourceConfig } from "../types.ts";

const BASE = "https://hiring.cafe";

function relativeToISO(s: string): string | null {
  const m = s.trim().match(/^(\d+)\s*([hdwm])/i);
  if (!m) return null;
  const n = Number(m[1]); const unit = m[2]!.toLowerCase();
  const ms = unit === "h" ? 3600e3 : unit === "d" ? 86400e3 : unit === "w" ? 604800e3 : 2592000e3;
  return new Date(Date.now() - n * ms).toISOString();
}

function companyFromBlob(blob: string): string | null {
  if (!blob) return null;
  const cut = blob.split(/(?:NYSE|NASDAQ|NSE|BSE|LSE|TSX|ASX|SEHK|Euronext|Frankfurt|Stock Exchange|:)/i)[0]?.trim();
  return cut && cut.length <= 60 ? cut : (blob.slice(0, 60) || null);
}

/** type: hiringcafe — { query, maxScrolls?, searchState?, enabled? } */
export async function hiringCafeAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled === false) return [];
  const query = String(cfg.query ?? "").trim();
  const maxPages = Number(cfg.maxPages ?? 25); // 40/page; cap (e.g. 25 ≈ 1000 results). Raise for more.
  const searchState: Record<string, unknown> = { searchQuery: query };
  if (Array.isArray(cfg.workplaceTypes) && cfg.workplaceTypes.length) searchState.workplaceTypes = cfg.workplaceTypes; // Remote/Hybrid/Onsite
  if (Array.isArray(cfg.commitmentTypes) && cfg.commitmentTypes.length) searchState.commitmentTypes = cfg.commitmentTypes; // Full Time/Part Time/Contract/Internship/Temporary
  if (Array.isArray(cfg.locations) && cfg.locations.length) searchState.locations = cfg.locations;
  Object.assign(searchState, (cfg.searchState as object) ?? {}); // advanced passthrough
  const enc = encodeURIComponent(JSON.stringify(searchState));

  return withPage({ site: "hiringcafe", timeoutMs: 45000 }, async (page) => {
    // hiring.cafe paginates via a &page=N query param (0-indexed; page 1 = no param).
    const collected = new Map<string, string[]>();
    for (let n = 0; n < maxPages; n++) {
      await page.goto(`${BASE}/?searchState=${enc}${n > 0 ? `&page=${n}` : ""}`, { waitUntil: "domcontentloaded", timeout: 45000 });
      try {
        await page.waitForSelector('a[href^="/job/"]', { timeout: 15000 });
      } catch {
        if (n === 0) console.warn(`[hiringcafe] "${query}" — no job cards rendered`);
        break;
      }
      await page.waitForTimeout(700);
      const batch = await page.evaluate(() => {
        const out: { href: string; lines: string[] }[] = [];
        for (const a of Array.from(document.querySelectorAll('a[href^="/job/"]'))) {
          const href = a.getAttribute("href");
          if (!href) continue;
          let el: HTMLElement = a as HTMLElement;
          for (let k = 0; k < 6 && el.parentElement; k++) { el = el.parentElement; if ((el.innerText || "").length > 60) break; }
          out.push({ href, lines: (el.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean) });
        }
        return out;
      });
      let fresh = 0;
      for (const c of batch) if (!collected.has(c.href)) { collected.set(c.href, c.lines); fresh++; }
      if (fresh === 0 || batch.length < 40) break; // no new posts or last (short) page
      await jitter(800, 1600);
    }
    const raw = Array.from(collected, ([href, lines]) => ({ href, lines }));

    const jobs = raw.map(({ href, lines }) => {
      const title = lines[1] || lines[0] || "(untitled)";
      const location = lines[2] || null;
      const workplace = lines[3] || "";
      const company = companyFromBlob(lines.slice(5).join(" "));
      return makeJob({
        source: "hiringcafe",
        externalId: href,
        title,
        company,
        location,
        url: BASE + href,
        remote: /remote/i.test(workplace) || /remote/i.test(location ?? ""),
        postedAt: relativeToISO(lines[0] || ""),
        raw: { href, lines },
      });
    }).filter((j) => j.title && j.title !== "Job Posting" && j.title !== "(untitled)");

    console.log(`[hiringcafe] "${query}" → ${jobs.length} cards`);
    return jobs;
  });
}
