# HyperSignal-Hiring

Local, multi-client **hiring-signal radar**. Polls open RSS feeds, truly public
(keyless) job APIs, and Craigslist HTML; matches every new posting against each
client's ICP filters; surfaces matches on a local dashboard and POSTs them to
per-client webhooks.

Built for signals like Hiring4Less's: a US business posting a fresh listing for an
**outsourceable role** (customer support, data entry, VA, bookkeeping, receptionist…)
is a "why pay local rates?" outreach opening.

## Why these sources

No logins, no API keys. Verified live (June 2026) via `npm run probe`:

| Tier | Sources | Notes |
|---|---|---|
| 1. Public keyless APIs | Greenhouse, Lever, Ashby (per-company), The Muse, Remotive, Arbeitnow, Himalayas (paginated), HN Algolia | Best company-level signal (ATS have company names) |
| 2. Open RSS | RemoteOK, We Work Remotely, Remotive, Jobicy, WP Job Manager career pages | Remote-heavy = good offshore-staffing fit |
| 3. Craigslist HTML | `li.cl-static-search-result` via fetch + cheerio | **Local backbone.** Craigslist RSS is 403-blocked; HTML works |
| 4. Browser-driven (Playwright) | **SimplyHired** (Firefox), **RefereeAI**, **hiring.cafe** | Real fortified browser + coherent fingerprint; see below |
| 5. Walled scrape (off) | Indeed, ZipRecruiter, Google Jobs | Heaviest bot walls — needs a paid unblocker; `enabled: false` by default |

### Browser-driven sources & anti-bot

`simplyhired`, `refereeai`, `hiringcafe` use Playwright (lazy-loaded). Probed live June 2026
— all return data **for free** under this setup, no proxies:

- **Coherent fingerprint per session** (Camoufox-style via `fingerprint-injector`: UA, `sec-ch-ua`,
  platform, locale, timezone, screen all from one real browser) — rotated per session, never per request.
  Plain UA randomization is *not* used (an inconsistent fingerprint is more detectable).
- **Hourly+ cadence** (low volume = best cloak) and the **local residential IP** (sidesteps the
  datacenter-IP signal most paid-proxy advice exists to solve).
- **SimplyHired** uses Playwright **Firefox** + the page's own opaque `cursor=` pagination; if DataDome
  ever walls us, the adapter detects it and returns `[]` (never crashes the cycle).
- **hiring.cafe** & **RefereeAI** are server-rendered (their JSON APIs are locked), so we scrape the
  rendered cards: hiring.cafe via its `?searchState=` URL, RefereeAI by typing the query then reading cards.

Probe them in isolation: `npm run probe:browser -- simplyhired bookkeeper "Houston, TX"`
(also `hiringcafe`, `refereeai`). Requires `npx playwright install chromium firefox` once.

### Pagination (deep by default)

Every source that supports paging now **exhausts results** (with a high safety cap, set
per source via `maxPages` / `pages`). Verified live:

| Source | Mechanism | Result (focused query) |
|---|---|---|
| Craigslist | `&s=` offset, 120/page | 24 → **311** |
| hiring.cafe | `&page=N` URL param, 40/page (2,864 total seen) | 40 → **798** |
| SimplyHired | numbered `paginationBlock{N}`, 20/page | 20 → all pages (`maxPages` 20) |
| The Muse | `?page=N`, 20/page | 20 → 100+ |
| Arbeitnow | `?page=N`, 100/page | 100 → **388** |
| HN Algolia | `?page=N` (Algolia caps at 20 pages) | 50 → 150+ |
| Himalayas | `?offset=`, ~20/page (offset works) | 60 → 400+ |
| ATS (GH/Lever/Ashby) | n/a — one call returns the whole board | full board |
| RSS feeds | n/a — feed is "latest N" | full feed |
| **RefereeAI** | `?search=&page=N` URL paging, ~10/page | 10 → **all (~254)** with `maxPages` |
| **Remotive** | website is **Cloudflare-walled** (won't clear any headless/headful browser); API + RSS both cap at ~30–36 | ~30 |

> **Remotive note:** its public site sits behind an aggressive Cloudflare challenge that does
> not clear with a fingerprinted Chromium (headless or headful), Firefox, or a real Chrome
> channel — so it can't be DOM-scraped for free. Its keyless API and RSS feed both cap at
> ~30–36 recent jobs. Use the Remotive RSS feed (an `rss` source) for the same ~36; getting
> more would require a paid unblocker (the Indeed tier).

Deeper pagination makes a manual **Fetch New Jobs** slower (more pages = more requests);
lower a source's `maxPages` in the client config if you want faster, shallower runs.

## Run

```bash
npm install
npm run cycle     # run one ingest cycle and exit (verification)
npm run start     # run a cycle, then schedule all sources + serve dashboard on :4000
npm run probe     # re-probe every candidate source live
```

Dashboard: http://localhost:4000 — filter matches by client / source / state /
remote / recency, search, and see top hiring companies by velocity.

## Configure a client

Everything for a client lives in `clients/<name>.yaml` (see `clients/_example.yaml`):

| What | Where in the YAML |
|---|---|
| **Which keywords are searched/pulled** | `sources:` — Craigslist `queries:`, Muse `category:`, ATS `boards:`, RSS `urls:` |
| **Which postings are kept** | `filters.include_keywords` / `filters.exclude_keywords` |
| **Geo / remote scope** | `filters.geos` (`country`, `states`, `cities`) / `filters.remote_only` |
| **Company-velocity thresholds** | `company_signals.min_open_roles`, `flag_repeat_postings` |
| **Where matches are sent** | `delivery.webhook_url` (per client) |

**Two ways to configure** — they stay in sync:
- **Dashboard editor** (no restart): **+ New client** / **Edit** opens a slide-over to set
  keywords, geo, sources (JSON), and the webhook. Saving validates, hot-reloads the
  scheduler, and writes the YAML back as a backup.
- **YAML files** — edit `clients/*.yaml` directly and restart.

Config is stored in SQLite (`clients` table) as the runtime source of truth; YAML files
seed new clients on first boot and serve as human-readable backups. Add a client = new
file *or* the New-client button. The same posting can match several clients (multi-tenant).
On start (and on every save) **backfill** re-matches the existing job pool against each
client — so a new client populates immediately, and those historical matches are marked
delivered so they don't flood a freshly-set webhook.
`${ENV_VAR}` is interpolated in config strings (webhook secrets, scrape unblocker URL).

### Per-source filters (editor sidebar)

The editor renders a **structured card per source** with that source's native filters —
no JSON required (an "advanced JSON" fallback is still there). Examples:

| Source | Native filters exposed |
|---|---|
| Craigslist | cities, queries, category/subcategory, employment type, ZIP + radius, max pages |
| SimplyHired | query, location, **posted-within (1–30 days)**, max pages |
| hiring.cafe | query, **workplace (Remote/Hybrid/Onsite)**, **job type (Full/Part/Contract/Intern/Temp)**, max pages |
| The Muse | locations, categories, levels, companies, max pages |
| Remotive | search, category, limit | Himalayas | search, category, per-page, pages |
| ATS | per-company boards (provider + token) | Hacker News | query, max pages |

These are applied at the *source* (so you pull a tighter set), then the client-level
include/exclude/geo/remote filters apply on top. **Scheduled crons and the manual Fetch use
the exact same adapters**, so deep pagination + native filters apply to both.

### Webhook delivery

Per client, in `delivery`:
- `webhook_url` — Slack / Zapier / LGM / Sendkit / anything. Blank = dashboard-only.
- `mode: realtime` (default) — fires the moment a poll finds new matches for the client.
- `mode: scheduled` + `schedule: "0 9 * * *"` — batches matches and POSTs a digest on the cron.

The editor's **Test** button sends a sample payload so you can confirm the endpoint works.

## Dashboard views

The segmented tabs at the top switch views:
- **All clients** — every match in one place, filterable, with a Client column.
- **Per client** — scopes the entire dashboard (stats, velocity, table) to that client,
  shows their config summary, and hides the Client column. Selection persists.

Within any view: filter by **source** and **remote** (multi-select checkbox dropdowns —
pick any combination), plus state / recency and full-text search.

### Fetch New Jobs (on-demand)

Each client view has a **Fetch New Jobs** button that runs all of that client's sources
immediately with a **live progress bar** (Server-Sent Events — per-source counts stream in
without a refresh). It has a **5-minute cooldown** per client; clicking during cooldown shows
a warning and lets you override. New postings are matched and delivered (realtime clients)
right away; historical dupes are skipped.

## How it works

```
clients/*.yaml → adapters (rss | publicApi | craigslist | scrape)
  → normalize → raw_jobs (SQLite, dedup by source+external_id)
  → matcher (per client: include/exclude/geo/remote → match_reason)
  → matches (dedup by job+client) → dashboard + per-client webhook
```

- **Storage:** `node:sqlite` (built into Node ≥22.5 — no native build). DB lives in
  `data/signals.db`; access is isolated in `src/db.ts` (swap point for Postgres/Neon).
- **Scheduling:** `node-cron`, one job per (client, source), each on its own interval.
- **Dedup:** `raw_jobs UNIQUE(source, external_id)` and `matches UNIQUE(job_id, client)`.

## Webhook payload

```json
{ "client": "hire4less", "count": 12, "signals": [
  { "id": "...", "company": null, "title": "Bilingual Receptionist",
    "location": "Houston", "state": "TX", "remote": false,
    "source": "craigslist:houston", "url": "https://...", "posted_at": null,
    "match_reason": "kw:\"receptionist\" · geo:TX · src:craigslist" }
]}
```

Point `delivery.webhook_url` at a Slack incoming webhook, an LGM/Sendkit inbox
webhook, or Zapier/Make — no code change.

## Known limits (v1)

- **Company-velocity signal needs company names**, which Craigslist/RSS list views
  don't include — it's populated mainly by ATS sources. Add `ats` boards (or fetch
  Craigslist detail pages) to enrich it.
- **Indeed/LinkedIn/ZipRecruiter** stay off until a paid unblocker is configured.
- HN Algolia OR-queries are weak (Algolia treats the query as text); low yield.
