// Walled-board scrape tier (Indeed/ZipRecruiter/Google Jobs).
// Probed June 2026: Indeed & ZipRecruiter return 403 to plain fetch (Cloudflare/
// bot-wall). Reliable access needs a paid unblocker/proxy. This adapter is OFF
// unless a source sets `enabled: true` AND provides an `unblocker` URL.
//
// Playwright is intentionally NOT imported at module load (heavy chromium dep);
// it is lazy-loaded only if/when a scrape source is actually enabled.
import type { RawJob, SourceConfig } from "../types.ts";

export async function scrapeAdapter(cfg: SourceConfig): Promise<RawJob[]> {
  if (cfg.enabled !== true) {
    return []; // disabled by default — no cost, no ToS exposure
  }
  const unblocker = (cfg.unblocker as string | undefined)?.trim();
  if (!unblocker) {
    console.warn(`[scrape:${cfg.provider}] enabled but no unblocker configured — skipping (would be blocked).`);
    return [];
  }
  // Wiring point: route through the configured unblocker (ScrapFly/BrightData/
  // Browserless) or a Playwright session behind residential proxies, then parse
  // the provider's result list. Left as an explicit opt-in integration.
  console.warn(`[scrape:${cfg.provider}] unblocker path not yet implemented — configure provider integration.`);
  return [];
}
