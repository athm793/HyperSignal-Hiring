// Canonical shapes shared across the engine.

/** A normalized job posting from any source. */
export interface RawJob {
  /** stable dedup id = sha1(source + ":" + externalId) */
  id: string;
  source: string;        // e.g. "rss:remoteok", "ats:greenhouse:stripe", "craigslist:newyork"
  externalId: string;    // guid/link/api job id
  title: string;
  company: string | null;
  location: string | null;
  state: string | null;  // 2-letter US state if derivable
  remote: boolean;
  url: string;
  postedAt: string | null; // ISO
  domain?: string | null;    // company domain, when the job URL points at the company's own site
  expiresAt?: string | null; // explicit close date where a source provides one (Himalayas, ATS)
  status?: "open" | "closed"; // explicit lifecycle when a source tells us (hiring.cafe is_expired)
  raw: unknown;          // original payload (stored as JSON)
}

/** A job that matched a client's filters. */
export interface Match {
  jobId: string;
  client: string;
  matchReason: string;
}

// ---- Client config (validated by src/config.ts) ----

export interface ClientFilters {
  include_keywords?: string[];
  exclude_keywords?: string[];
  geos?: { country?: string; states?: string[]; cities?: string[] };
  remote_only?: boolean;
}

export interface CompanySignalRules {
  min_open_roles?: number;
  flag_repeat_postings?: boolean;
}

export interface SourceConfig {
  type: "rss" | "craigslist" | "wp_job_manager" | "ats" | "muse" | "remotive" | "arbeitnow" | "himalayas" | "hnalgolia" | "scrape" | "hiringcafe" | "refereeai" | "simplyhired";
  interval: string;          // cron expression
  enabled?: boolean;         // default true
  [key: string]: unknown;    // per-adapter params
}

/** The one standardized search a (non-technical) user fills in. Mapped onto every source. */
export interface SearchSpec {
  keywords: string[];                       // what — used as native query AND match filter
  exclude?: string[];                       // words that drop a posting
  excludeCompanies?: string[];              // company names to drop (staffing agencies, etc.)
  location?: string;                        // where — "Houston, TX" / "United States"
  remote?: "any" | "remote" | "hybrid" | "onsite";
  jobTypes?: string[];                      // Full Time, Part Time, Contract, Internship, Temporary
  datePostedDays?: number;                  // 0 = any; 1/3/7/14/30 = freshness
  category?: string;                        // canonical job function (narrows native source params)
  seniority?: "any" | "entry" | "mid" | "senior"; // experience level (matcher heuristic, all sources)
  matchIn?: "title" | "all";                // where keywords must appear (default: all)
  keywordMode?: "any" | "all";              // match ANY keyword (default) or require ALL
  searchDepth?: "quick" | "standard" | "deep"; // browser page budget shared across keywords
}

/** Auto-derived/curated extras the user never has to touch. */
export interface AdvancedSources {
  craigslistCities?: string[];
  atsBoards?: { provider: string; client: string }[];
  rssUrls?: string[];
}

/** Source TYPES a client searches (toggles). */
export type SourceType = SourceConfig["type"];

export interface ClientConfig {
  name: string;
  active: boolean;
  search: SearchSpec;
  sources: SourceType[];                    // which source types to run
  advanced?: AdvancedSources;
  refreshCron?: string;                     // one schedule per client (default hourly)
  company_signals?: CompanySignalRules;
  delivery?: {
    webhook_url?: string;
    mode?: "realtime" | "scheduled";
    schedule?: string;
  };
}
