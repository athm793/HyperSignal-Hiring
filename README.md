# HyperSignal-Hiring

**Find hiring signals for free.** Local, multi-tenant **hiring-signal radar**. Polls open
RSS feeds, truly public (keyless) job APIs, Craigslist HTML, and browser-scraped boards;
matches every new posting against each search's standardized filters; surfaces matches on a
local dashboard and POSTs them to per-search webhooks. No logins, no API keys, no proxies.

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

## Configure a search

You fill in **one standardized search** (built for a non-technical user — no JSON, no
per-source setup). It's mapped automatically onto every source you tick, and the matcher
applies the same filters uniformly on top. A "search" is a tenant — the same posting can
match several searches, each with its own filters and webhook.

| Field | What it does | Mapped onto |
|---|---|---|
| **Job titles / keywords** | one per line — searched natively *and* used as the match filter | every source's query |
| **Match keywords in** | title only, or title + company + location | matcher |
| **Require** | any keyword (default) or all keywords | matcher |
| **Job function** | Customer service, Admin, Accounting, Sales, … | Craigslist category, Muse category |
| **Experience level** | entry / mid / senior | Muse level + a title heuristic on every source |
| **Location** | "Houston, TX" / blank = anywhere | Craigslist cities, SimplyHired/hiring.cafe location |
| **Remote** | any / remote / hybrid / on-site | hiring.cafe workplace + matcher |
| **Job type** | Full/Part/Contract/Intern/Temp | Craigslist employment type, hiring.cafe commitment |
| **Posted within** | any / 1 / 3 / 7 / 14 / 30 days | freshness filter (keeps undated jobs) |
| **Search depth** | All pages (default) / Balanced / Fast | per-keyword page ceiling (see below) |
| **Exclude words / companies** | drop postings containing these | matcher |
| **Notify me** | webhook URL — blank = dashboard only | `delivery.webhook_url` |

**Search depth & multi-keyword:** every keyword is searched on every source with its own
full pagination — no keyword cap. `searchDepth` only sets the per-keyword page ceiling
(All pages exhausts each query; adapters stop early when a query runs out, so a narrow
keyword ends after a few pages). 15+ keywords are fine.

**Two ways to configure, kept in sync:**
- **Dashboard editor** (no restart): **+ New search** / **Edit** opens a slide-over with the
  fields above. Saving validates, hot-reloads the scheduler, and writes a YAML backup.
- **YAML files** — edit `clients/*.yaml` directly and restart. Legacy per-source configs are
  auto-migrated to the standardized shape on read.

Config is stored in SQLite (`clients` table) as the runtime source of truth; YAML files
seed new searches on first boot and serve as backups. On start and on every save,
**backfill** re-matches the existing job pool against each search (so a new search populates
immediately, with historical matches marked delivered so they don't flood a fresh webhook).
Deleting a search removes it and its matches; a **self-healing purge on every reload** drops
any matches whose search no longer exists, so a deleted search never lingers in the dashboard.
`${ENV_VAR}` is interpolated in config strings (webhook secrets, scrape unblocker URL).

### Webhook delivery

Per search, in `delivery`:
- `webhook_url` — Slack / Zapier / LGM / Sendkit / anything. Blank = dashboard-only.
- `mode: realtime` (default) — fires the moment a poll finds new matches for the search.
- `mode: scheduled` + `schedule: "0 9 * * *"` — batches matches and POSTs a digest on the cron.

Deliveries are **batched** so a backlog never lands as one giant request: at most
`webhookBatchSize` signals per POST (set in **Settings**, default 100; `0` = unlimited).
Each request carries identifying headers and is only marked delivered on a `2xx` — a failed
batch stops delivery and retries next cycle, so you never get duplicates. Only *new* matches
fire; historical/backfilled jobs never do.

```
X-HyperSignal-Event: matches.new
X-HyperSignal-Client: <search name>
X-HyperSignal-Delivery: <uuid, shared across a delivery's batches>
X-HyperSignal-Batch: 2/5
X-HyperSignal-Count: <signals in this batch>
```

The editor's **Test** button sends a sample payload (with the same headers) so you can
confirm the endpoint works.

## Dashboard views

The segmented tabs at the top switch views:
- **All clients** — every match in one place, filterable, with a Client column.
- **Per client** — scopes the entire dashboard (stats, velocity, table) to that client,
  shows their config summary, and hides the Client column. Selection persists.

Within any view: filter by **remote**, **state**, **status** (open/closed), recency, and
full-text search. The UI intentionally does **not** surface which back-end boards a job came
from — sources are an implementation detail, not shown in the dashboard.

Each posting shows an **Open / Closed** status and (when the employer hosts its own careers
page) the **company domain** under the company name. Status is set by explicit expiry,
disappearance (not re-seen in 14 days), or the on-demand **Verify open** action (re-checks
URLs and closes 404s). "Hide old" reversibly removes a search's old jobs (restorable).

### Fetch New Jobs (on-demand)

Each search view has a **Fetch New Jobs** button that runs all of that search's sources
immediately with a **live progress bar** (Server-Sent Events — per-source counts stream in
without a refresh). It scrapes every keyword across all pages (per the search's depth), so it
can take a few minutes. A **5-minute cooldown** per search guards against hammering sites;
clicking during cooldown shows a warning and lets you override. New postings are matched and
delivered (realtime searches) right away; historical dupes are skipped. Scheduled crons and
the manual Fetch use the **exact same adapters**, so the same pagination + filters apply to both.

## Account Check (CSV of company names → are they hiring?)

The **Account Check** section answers "which of my target accounts are hiring for this role?"
Every check is **saved, named, and searchable** — runs continue server-side (independent of the
browser tab) and can be stopped, re-opened, and exported at any time.

1. **+ New check** → name it, upload a CSV of **company names** (one per line, or a `company`
   column), and set role keywords + filters (**country** dropdown, remote, posted-within).
2. For each company we query a 40+-ATS aggregator's **company facet** (deterministic — the
   canonical employer entity, not a text search), pull all of that company's openings, then apply
   your filters with the same matcher the dashboard uses. A full-text fallback catches names that
   differ from the canonical (e.g. "Yum Brands" vs "Yum! Brands"). The **country** filter is a
   local post-filter on each job's location (the aggregator ignores a bare country string), so a
   US check won't surface London/India roles; switching country re-filters instantly from cache.
3. The detail view shows the **search parameters**, a live progress bar, and a results table that
   **builds row-by-row in real time** as the run progresses — each opening with the **matched
   company name** (so you can confirm the right employer), role, location, status, and apply URL.
4. **Stop** anytime (queued companies skip; an in-flight batch winds down between pages — partial
   results are kept), **Export CSV**, or **Delete**. The saved-search list is filterable by name
   and shows each check's status + hiring counts.

Deterministic on the matched entity; use the employer's listed name (loose variants may miss).
The export's matched-name column makes any mismatch visible. Saved checks persist in the
`account_searches` table (params + counters + the growing results); a `running` row left behind
by a restart is automatically marked `stopped` on boot.

## How it works

```
one standardized search → materialize onto each source → adapters
  (rss | publicApi | craigslist | browser: simplyhired/hiringcafe/refereeai)
  → normalize → raw_jobs (SQLite, dedup by source+external_id)
  → matcher (exclude words/companies · keyword any/all · match-in · seniority ·
             remote · date-posted → match_reason)
  → matches (dedup by job+client) → dashboard + per-search webhook (batched)
```

- **Storage:** `node:sqlite` (built into Node ≥22.5 — no native build). DB lives in
  `data/signals.db`; access is isolated in `src/db.ts` (swap point for Postgres/Neon).
- **Scheduling:** `node-cron`, one job per search (default hourly) running all its sources,
  plus a daily 3am retention-purge job.
- **Dedup:** `raw_jobs UNIQUE(source, external_id)` and `matches UNIQUE(job_id, client)`.

## Webhook payload

```json
{
  "event": "matches.new",
  "client": "hire4less",
  "delivery_id": "1f9c…",
  "batch": { "index": 1, "total": 1, "size": 100 },
  "count": 12,
  "total_count": 12,
  "signals": [
    { "id": "...", "company": null, "title": "Bilingual Receptionist",
      "location": "Houston", "state": "TX", "remote": false,
      "source": "craigslist:houston", "url": "https://...",
      "posted_at": null, "first_seen_at": "2026-06-24T09:55:33.712Z",
      "match_reason": "kw:\"receptionist\" · geo:TX · src:craigslist" }
  ]
}
```

`count` is signals in this batch; `total_count` is the whole delivery. `posted_at` can be
null (some sources don't expose it), so each signal also carries **`first_seen_at`** — when
we first ingested it — as a reliable fallback timestamp.

Point `delivery.webhook_url` at a Slack incoming webhook, an LGM/Sendkit inbox
webhook, or Zapier/Make — no code change.

## Settings: job retention & webhook batching

The **⚙ Settings** drawer (and `GET/PUT /api/settings`) holds app-wide options:

- **When a job gets old…** — `Keep all` (default), `Hide it` (filtered off the dashboard but
  kept in the DB; reversible), or `Delete it` (permanently removed — a cleanup runs daily at
  3am, plus a **Delete old jobs now** button). "Old" is measured from `posted_at`, falling
  back to when we first saw it.
- **Consider a job old after** N days — with a live count of how many jobs that affects.
- **Max jobs per webhook POST** — the batch size above.

The dashboard also opens with a dismissible **How it works** guide, and key controls carry
inline tooltips — so it's clear what every action does before you take it.

## Known limits (v1)

- **Company-velocity signal needs company names**, which Craigslist/RSS list views
  don't include — it's populated mainly by ATS sources. Add `ats` boards (or fetch
  Craigslist detail pages) to enrich it.
- **Posted dates:** every source provides them except **Craigslist** (its static search
  list omits the date — only the posting's detail page has it) and occasionally
  **SimplyHired** (parsed from the card's date chip when present). Missing dates show as "—".
- **Indeed/LinkedIn/ZipRecruiter** stay off until a paid unblocker is configured.
- HN Algolia OR-queries are weak (Algolia treats the query as text); low yield.
