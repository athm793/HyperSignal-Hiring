// Adapter registry: source type -> fetch(config) => RawJob[].
import type { RawJob, SourceConfig } from "../types.ts";
import { rssAdapter, wpJobManagerAdapter } from "./rss.ts";
import { craigslistAdapter } from "./craigslist.ts";
import { publicApiAdapters } from "./publicApi.ts";
import { scrapeAdapter } from "./scrape.ts";
import { hiringCafeAdapter } from "./hiringcafe.ts";
import { refereeAiAdapter } from "./refereeai.ts";
import { simplyHiredAdapter } from "./simplyhired.ts";

type Adapter = (cfg: SourceConfig) => Promise<RawJob[]>;

const registry: Record<string, Adapter> = {
  rss: rssAdapter,
  wp_job_manager: wpJobManagerAdapter,
  craigslist: craigslistAdapter,
  scrape: scrapeAdapter,
  hiringcafe: hiringCafeAdapter,
  refereeai: refereeAiAdapter,
  simplyhired: simplyHiredAdapter,
  ...publicApiAdapters, // ats, muse, remotive, arbeitnow, himalayas, hnalgolia
};

export function getAdapter(type: string): Adapter | undefined {
  return registry[type];
}

export const SUPPORTED_TYPES = Object.keys(registry);
