# HyperSignal-Hiring

**Find sales signals for free.** Local, multi-tenant **signal radar**: hiring signals built on
**hiring.cafe** (which aggregates 40+ ATS and job boards) **plus a multi-signal engine** —
funding filings, website tech-stack changes, DNS/email-tool detection, ATS switches, new
subdomains, company news, WARN layoff notices, app-store presence, Product Hunt launches, and
Meta ad activity — every source a free public one. Signals surface on a local dashboard and
POST to per-monitor webhooks. No logins, no API keys, no proxies.

## The multi-signal engine (v3)

Beyond job posts, **13 signal producers** answer "what changed at this company?" — each works in
**two modes**: a **one-off Signal Check** on an uploaded CSV of domains (current-state facts grid,
enrichment-style, exportable) and **continuous watchlist monitoring** (diff vs the last scan →
signals feed + `signals.new` webhooks). Every emission is idempotent by dedup key.

**On first scan.** The producers split into two kinds, and it matters for what a brand-new watchlist
sends you:

- **State-diff producers (10 of 13)** — DNS, ATS, tech stack, subdomains, SEC, Companies House, app
  presence, news, GDELT, Meta ads. These record a baseline on the first scan and emit **nothing**,
  so a new watchlist never floods your webhook with history. From the second scan on, only changes
  fire.
  **One exception:** app presence also emits `app-stale` on the very first scan. Staleness (an app
  with no update in 18 months) is computed from the app's own current state, not from a diff, so it
  fires with no baseline — see the "fires regardless of baseline" comment at `appPresence.ts:204`.
  A brand-new watchlist can therefore receive an `app-stale` signal immediately.
- **Event producers (3 of 13)** — hiring velocity, WARN notices and Product Hunt. These have no
  baseline — they never call `dbGetDomainState`/`dbReplaceDomainState` (the state helpers; grepping
  for the literal `domain_state` proves nothing, since no producer names the table directly) —
  because each of their findings *is* a dated event, kept unique by its own dedup key. They **do**
  emit on the very
  first scan: WARN reports any notice from the last **200 days** (`RECENT_DAYS`, warn.ts:18). So the
  first delivery for a new domain can legitimately include a layoff notice from months ago.

**One-off Signal Checks** report what they find on that single run and, if the check has a webhook
URL, deliver it (`src/server.ts` — "One-off checks can POST too"). Note the 10 state-diff producers
have no prior baseline in a check and therefore contribute **no signals** to it — a check surfaces
current-state *facts* in the grid. **Five** producers can add signals to a check, not three: the 3
event producers (velocity, WARN, Product Hunt), plus **news and GDELT**, which emit their current
matched items as signals when `ctx.snapshot` is set — and `signalCheck.ts` sets it on every check
(`news.ts:189`, `gdelt.ts:161`, `signalCheck.ts:70`). A check also runs
`readonly`, so it never advances the shared monitoring baseline and a watchlist on the same domain
does not miss its next diff.

| Producer | Source (all free, no keys) | Signals |
|---|---|---|
| Hiring velocity | your own jobs DB (no fetching) | posting spike, new location, chronic repost |
| DNS / email tools | plain DNS (MX + SPF + DMARC) | provider switch, sending tool added/removed (Klaviyo, Outreach, HubSpot…) |
| ATS in use | existing Greenhouse/Lever/Ashby/SmartRecruiters/Personio/Workable/Recruitee probes | ATS switched |
| Website tech stack | homepage + webappanalyzer fingerprints | tech added / removed |
| New subdomains | certificate transparency (crt.sh → Cert Spotter fallback) | new product surfaces |
| SEC filings | official EDGAR full-text search API | Form D raise, 8-K, S-1 (IPO prep) |
| UK filings | Companies House API (**needs a free key** — the producer is off until one is saved in Settings) | share allotment (SH01) — a UK company issuing new shares, i.e. a raise |
| Mobile apps | official iTunes Search API + public Play probe | app published, app gone stale |
| Company news | Google News RSS (4 English editions + up to 3 local-language ones), keyword-classified in ~15 languages | leadership, funding, layoffs, expansion, partnership, launch |
| Global news wire | GDELT DOC 2.0 API (tokenless, worldwide, multilingual) | funding only (`gdelt-funding`) — a second, non-Google read on raises |
| WARN notices | US state layoff filings — an aggregate of **~43 states + DC** (~88k notices), plus a live scrape of NY's own page because NY lags ~7 weeks in the aggregate | warn-layoff |
| Product Hunt | tokenless public feed | ph-launch |
| Meta ad activity | the public Ad Library page, worldwide by default (fingerprinted browser, no account) | ads started / stopped |

### Worldwide, and honest about what it doesn't know

Every signal type carries a **category** (`src/signals/taxonomy.ts`) so the regional names for one
event sit together: a US Form D, a UK share-allotment filing and a press report are all `funding`.
The feed **collapses** repeat reports of the same event on the same company into one row, keeping
the hardest evidence as the headline (official filing > our own observation > press) and listing
the rest under "+N more sources". The exact `signal_type` never changed, so webhooks and dedup
history are untouched; payloads gained `signal_category` and `evidence_rank`.

Country is derived only when it's certain (`src/geo.ts`) — "Berlin, DE" is Germany, "Wilmington, DE"
is Delaware, and anything unclear is **null, never "US"**. Producers follow the same rule: a
country-scoped ad search that finds nothing reports *undetermined*, not "no ads"; an app missing
from a storefront the company may not even use is *unknown*, not *absent*; a salary with no stated
currency is shown as a bare number rather than invented dollars.

Two producers are US registries by nature and stay US-only: **SEC EDGAR** and **WARN** layoff
notices. Their non-US equivalents are Companies House (UK, opt-in with a free key) and the news /
GDELT producers.

The **Signals** view has a filterable **Feed** (per-monitor, per-type, searchable, dismissible)
and **Checks** (saved multi-signal runs with a live domain × signal grid + CSV export). Watchlists
pick which producers run after every fetch via "Signals to monitor".

Built for signals like Hiring4Less's: a business posting a fresh listing for an
**outsourceable role** (customer support, data entry, VA, bookkeeping, receptionist…)
is a "why pay local rates?" outreach opening.

## What's new in v2 (speed · sources · filters · workflow)

A large batch of capability + quality-of-life work landed after v1, all still **100% free**
(own IP, public unauthenticated APIs only — no proxies, no keys, no paid services):

- **Faster fetching.** Pages fetch in parallel/waves through the shared AIMD gate, scheduled
  refreshes **stop early** once a page is all-known jobs, and a **Fetch speed** dial
  (Gentle / Normal / Aggressive, in Settings) scales concurrency — always still backing off
  automatically on push-back.
- **Direct ATS sources + auto-discovery.** Alongside hiring.cafe, a watched domain is probed
  against **Greenhouse, Lever, and Ashby** public job-board JSON — and, only when none of those hit,
  **SmartRecruiters, Personio, Workable, and Recruitee** for non-US coverage (free, unauthenticated, full
  descriptions). Discovered boards are cached; the shared `dedup_key` collapses the same posting
  found via hiring.cafe **and** an ATS onto one row, enriching it with the fuller JD.
- **Free remote boards.** An opt-in per-search toggle adds **RemoteOK** and **WeWorkRemotely**.
- **Richer filters + columns.** The advanced-filter builder gained **salary min/max, years of
  experience, company size, industry, tools**, plus a **Salary** column and a **job detail
  drawer** (full JD, facts grid, links, star/hide) on a row click.
- **Fuzzy full-text search (FTS5).** An **"Any text (fuzzy)"** field plus per-field `fuzzy
  matches` ops, porter-stemmed with prefix support (`manage` hits "managing", `salesf*` hits
  Salesforce), so `java` no longer matches "javascript". MATCH input is sanitized against injection.
- **Triage.** Per-job **star**, reversible **hide** ("not interested" + undo), and **NEW** badges
  with live per-view unseen counts.
- **Companies view + GTM export.** One row per hiring company with a **hot-signal score**
  (open roles × recency × repeat), sortable, whole-row drill-in, and CSV / clipboard export of
  the whole filtered set (Clay/LGM/Prospeo-ready).
- **Sortable columns, run history & System panel.** Every table sorts server-side both ways; a
  **System** view shows a live health strip (gate profile, DB/WAL size, uptime, totals), the full
  **fetch-run history**, and the **Top technologies** leaderboard. Plus optional **desktop
  notifications** on new matches and **saved filter presets** per view.
- **Technology detection** — see the dedicated section below.

### Technology detection

HyperSignal scans each job's **title + description** against a dictionary of **~29k
technologies** (a TheirStack export merged with the maintained **webappanalyzer** / Wappalyzer
fork — `npm run merge:webappanalyzer`, free from GitHub raw; extensible via Settings import) and
records which ones each posting mentions. Detection is **local, free, and millisecond-fast** per
job via a word-boundary **n-gram matcher** — correct by construction: `java` never matches inside
`javascript`, names ending a sentence (`React.` / `.NET.`) and leading-symbol names (`.NET`)
still resolve, and short names like **R / Go / C** only match as standalone tokens (guarded
against `R&D`-style false positives). Jobs are tagged at ingest and via a one-time backfill
(streamed in batches so it scales to hundreds of thousands of jobs); re-importing re-scans everything.

- **Monitor-time filter (most powerful):** a search or watchlist can require technologies — it then
  only matches (and webhooks) postings that mention any of them. "Alert me whenever these companies
  hire for React" becomes a standing signal, set via the **Required technologies** picker in the
  search + watchlist editors, enforced in the matcher next to the keyword/exclude gates.
- **Filter (prominent):** a **"Technology" quick-filter pill** on the main toolbar of Client
  Monitoring, Account Monitoring, and the Jobs database — type-ahead over the dictionary,
  multi-select, filters instantly (any-of the picked technologies). Also available as a
  **"Technology (detected)"** field in the Advanced-filter builder (`includes` / `does not
  include` / `has any` / `has none`) when you need it combined with AND/OR logic.
- **Technologies view:** a dedicated sidebar tab to **search the whole dictionary** and see
  the **in-scope leaderboard**; clicking any technology drills into the Jobs database filtered by it.
- **Drawer chips:** the job detail drawer lists the technologies detected on that posting
  (distinct from the posting's own self-declared tool tags).
- **Leaderboard:** a **Top technologies** panel (on both the System view and the Technologies
  tab) ranks the most-mentioned technologies across matched postings in scope (Client vs Account
  monitoring) — a read on demand + hiring intent; every row is click-through to the filtered jobs.
- **Import:** Settings → **Technologies** takes a pasted/typed list (one-per-line, or
  `name,category,alias1|alias2`, or a TheirStack CSV) with **merge** or **replace**, then
  re-scans all stored jobs.
- **Export + webhook:** the Jobs-database CSV carries a **`technologies`** column, and the
  `matches.new` webhook carries the same detections as a **`technologies` array** (empty when none
  were found — never null). This matters most with the monitor-time filter above: a client can
  require React and, without it, be told about the match but never told what matched.

Endpoints: `GET /api/technologies` (typeahead), `GET /api/jobs/:id/technologies`,
`GET /api/technologies/leaderboard`, `POST /api/technologies/import`. The dictionary CSV is kept
local (gitignored) — it's not redistributed with the repo.

> The **Sources** and **Known limits (v1)** sections below describe the original v1 source model
> and predate the v2 ATS + remote-board work above; treat the list above as current where they differ.

## Sources — a per-search toggle

| Mode | Searches | Filtering |
|---|---|---|
| **Corporate** (default) | **hiring.cafe** only | All filters applied **server-side by hiring.cafe** (true 1:1) |
| **Corporate + Local Businesses** | hiring.cafe **+ Craigslist + SimplyHired** | hiring.cafe 1:1; the local sources add small/local-business reach (keyword + location only; a slim matcher refines them) |

hiring.cafe already indexes the ATS/board sources we used to poll separately (Greenhouse,
Lever, Ashby, Workable, The Muse, Remotive, Himalayas, HN Algolia, …), so those adapters were
removed — one source, far fewer moving parts. Craigslist + SimplyHired remain as the "Local"
tier behind the toggle for the local/SMB roles hiring.cafe is thinner on. The toggle is
per-search and defaults to **Corporate**.

### How the filters map (1:1 with hiring.cafe)

The UI builds hiring.cafe's exact `searchState` (see `src/hiringcafeFilters.ts` and
`docs/hiringcafe-contract.md`, reverse-engineered from the live site) and lets hiring.cafe
filter server-side. Filters: **location** (live autocomplete via hiring.cafe's
`/api/searchLocation`, proxied at `/api/location-autocomplete` — a real geocoded place, so a
"United States" filter never surfaces London/India), workplace type, job type/commitment,
experience level, department, role type, years of experience, salary (currency + period +
min/max), company size, industry, funding stage, security clearance, org type, founding year,
date posted, and sort. Only **exclude words / exclude companies** are applied locally.

### Fetching: HTTP-first, browser fallback (free, no proxies)

hiring.cafe server-renders every result into `<script id="__NEXT_DATA__">` (search → `ssrHits`,
`/org/<domain>` → `initialJobs`, job detail → `job_information.description`), so **no JS execution is
needed — the page HTML already carries all the data.** The browser was only ever there to clear
Cloudflare, so fetching runs as two lanes behind one shared governor (`src/sources/hcGate.ts` →
`hcFetchHtml`), both free and from your own IP:

- **HTTP lane (primary).** A plain `fetch` with realistic headers (`src/sources/transports.ts`).
  ~100× lighter than a browser context, so hundreds can run at once. Concurrency self-tunes via **AIMD**
  (the TCP-congestion idea): additive-increase while hiring.cafe is happy, multiplicative-decrease + a
  brief global cooldown when it challenges us, then ramp back. Knobs: `HC_HTTP_CONCURRENCY` (ceiling,
  default 24), `HC_COOLDOWN_MS` (default 15000), `HC_RAMP_AFTER` (clean results per +1, default 12).
- **Browser lane (fallback).** Used only when an HTTP request is actually challenged. The fingerprinted
  Playwright path (`src/sources/browser.ts`): a coherent per-session fingerprint (`fingerprint-injector`:
  UA, `sec-ch-ua`, platform, locale, timezone, screen from one real browser) on the **local residential
  IP**. Small fixed pool: `HC_MAX_CONCURRENCY` (default 6).

Both lanes return page HTML and feed the **same** `__NEXT_DATA__` parsers, so results are identical
(verified: the `/org/` path matches 1:1; keyword search matches except for hiring.cafe's own request-time
ranking jitter). The honest ceiling is what one residential IP tolerates — AIMD discovers it and the
browser fallback catches anything challenged. Force a single lane with `HC_TRANSPORT=http` (no fallback)
or `HC_TRANSPORT=browser` (old behavior). **Free, no proxies, ever.** SimplyHired (Firefox) and Craigslist
keep using the browser path and return `[]` gracefully if DataDome ever walls them.

**Optional anti-detect engine (experimental).** If Cloudflare blocks on the browser-fallback lane become
chronic, set `BROWSER_ENGINE=camoufox` to swap the browser layer (in `src/sources/browser.ts`, the single
`runPage` swap point) for **Camoufox** — a Firefox fork that spoofs fingerprints at the C++ level before
any JS runs, which beats Cloudflare/DataDome more reliably than the JS-layer `fingerprint-injector`. The
fallback keeps working unchanged (it still drives a normal Playwright `page`). It's opt-in because it pulls
a ~100MB browser binary:

```bash
npm i camoufox-js && npx camoufox-js fetch   # one-time
BROWSER_ENGINE=camoufox npm run cycle        # A/B against the default Chromium stack
```

Camoufox does its own fingerprinting (we skip `fingerprint-injector` for it) and `geoip` keeps the
timezone/locale coherent with your real IP. Tradeoff vs the default: one coherent fingerprint per
process run (not rotated per session), and a heavier binary. Leave `BROWSER_ENGINE` unset for the
default Chromium + `fingerprint-injector` path (nothing extra to install).

Pagination is **deep by default** (`searchDepth`: deep / standard / quick → per-keyword page
ceiling); each adapter stops early when a query is exhausted. Lower it for faster, shallower runs.

## Run

```bash
npm install
npm run cycle             # run one ingest cycle and exit (verification)
npm run start             # serve the dashboard on :4000 and schedule all sources — does NOT
                          #   run a cycle at boot; the first fetch happens on its schedule
INITIAL_FETCH=1 npm run start   # …and run one cycle immediately at boot as well
npm test                  # unit tests — source adapters, signal producers, matching, DB paths
npm run typecheck         # tsc --noEmit
npm run probe             # re-probe every candidate source live
```

**Configuration:** `.env.example` lists all **34** environment variables the code actually reads,
each commented out and showing its real built-in default — so an untouched copy changes nothing.
Copy it to `.env` and uncomment only what you want to override; `src/env.ts` loads that file before
anything else starts (no dependency — it is ~40 lines over `node:fs`). A variable already set in
your shell always wins over the file, so `HOST=0.0.0.0 npm start` still works as a one-off.

Dashboard: http://localhost:4000 — filter matches by client / source / state /
remote / recency, search, and see top hiring companies by velocity.

## Configure a search

You fill in **one search** using the **same filter panel** the Account Check uses — modeled
1:1 on hiring.cafe. Everything except exclude-words/companies is applied **server-side by
hiring.cafe**. A "search" is a tenant — the same posting can match several searches, each with
its own filters and webhook.

| Field | What it does | Applied by |
|---|---|---|
| **Job titles / keywords** | one per line; one hiring.cafe query per keyword, unioned | hiring.cafe `searchQuery` |
| **Sources** | Corporate / Corporate + Local Businesses toggle | source set (see above) |
| **Location** | live autocomplete (city / state / country); multi-select chips | hiring.cafe `locations` (geocoded place) |
| **Workplace / Job type / Experience / Department / Role** | multi-select, exact hiring.cafe options | hiring.cafe `searchState` |
| **Years of experience · Salary (currency/period/min/max) · Company size · Industry · Funding · Security clearance · Org type · Founding year** | hiring.cafe's full advanced filter set | hiring.cafe `searchState` |
| **Posted within / Sort** | date-posted + sort order | hiring.cafe `dateFetchedPastNDays` / `sortBy` |
| **Search depth** | All pages (default) / Balanced / Fast | per-keyword page ceiling |
| **Org domains** | monitor specific companies by domain via hiring.cafe `/org/<domain>` (deterministic, no name matching); one per line | `hcorg` adapter + local matcher |
| **Include companies tracked elsewhere** | off by default; when on, this search also matches `/org/` roles fetched by *other* watchlists/account checks — not just its own keyword results + listed domains | local matcher (`includeOrgJobs`) |
| **Exclude words / companies** | drop postings containing these | local matcher |
| **Notify me** | webhook URL — blank = dashboard only | `delivery.webhook_url` |

> Advanced filters apply to **Corporate (hiring.cafe)** results. In "+ Local" mode, Craigslist
> and SimplyHired support only keyword + location, so they get that subset plus the slim matcher.

**Search depth & multi-keyword:** every keyword is searched with its own full pagination —
no keyword cap. `searchDepth` only sets the per-keyword page ceiling (adapters stop early when
a query runs out). 15+ keywords are fine.

**Two ways to configure, kept in sync:**
- **Dashboard editor** (no restart): **+ New search** / **Edit** opens a slide-over with the
  fields above. Saving validates, hot-reloads the scheduler, and writes a YAML backup.
- **YAML files** — edit `clients/*.yaml` directly and restart. Legacy per-source configs are
  auto-migrated to the standardized shape on read.

Config is stored in SQLite (`clients` table) as the runtime source of truth; YAML files
seed new searches on first boot and serve as backups. On start and on every save,
**backfill** re-syncs each search against the existing job pool in **both directions** — it
**adds** newly-qualifying matches (a new or broadened search populates immediately, with historical
matches marked delivered so they don't flood a fresh webhook) **and prunes** matches that no longer
qualify, so tightening a filter (removing a keyword, adding an exclude word) actually clears stale
matches instead of leaving them on the dashboard. Deleting a search removes it and its matches; a
**self-healing purge on every reload** drops any matches whose search no longer exists, so a deleted
search never lingers in the dashboard.
`${ENV_VAR}` is interpolated in config strings (e.g. webhook secrets).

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
X-HyperSignal-Schema: 2
X-HyperSignal-Client: <search name>
X-HyperSignal-Delivery: <uuid, shared across a delivery's batches>
X-HyperSignal-Batch: 2/5
X-HyperSignal-Count: <signals in this batch>
```

The editor's **Test** button sends a sample payload (with the same headers) so you can
confirm the endpoint works.

## Dashboard views

The left sidebar has nine entries. **Home** is where the app opens: one unified list of accounts to
work, pooled across Client and Account monitoring rather than scoped to either. The rest are
**Signals** (feed + saved checks), **Client Monitoring** (keyword searches), **Account Monitoring**
(domain watchlists), **Account Checking**, the **Jobs database**, **Technologies**, **System**, and
the **Guide**. Within a monitoring feature, the
segmented tabs pick **All** (every match for that feature, with a Client column) or a **single monitor**
(scopes the whole dashboard to it). The active tab + selection **persist across reload/restart**.

The stat cards are scoped to the active tab — **Jobs found** counts the distinct jobs *that feature*
matched (not the global scan total), alongside total matches, open now, and companies hiring.

**Filtering.** Quick filters: **remote**, **state**, **status**, **seniority**, recency, and search.
Plus an **Advanced filter** builder in every view — stack conditions over ANY field (title, company,
**description**, location, seniority, status, source, state, **country** (ISO alpha-2, derived only
when certain — see above), industry, remote, posted, **salary min/max + salary currency**, years of
experience, company size, tools, detected **technology**, and — in the Jobs database — the **monitor**
that produced the job: 21 fields in all. Combine them with **ALL / ANY** groups and **nesting**, with a
**case-sensitive** toggle. It compiles to parameterized SQL for the monitoring + Jobs-database views and
runs client-side over Account-Check results — the same tree, evaluated identically (injection-safe: only
a fixed field/op registry is ever emitted). The active filter persists per view. The UI intentionally
does **not** surface which back-end boards a job came from.

Each posting shows an **Open / Closed** status, the **company domain** (when self-hosted), and a **Job
description** column: org-domain / watchlist / account-check jobs carry the **full scraped prose JD**;
keyword-search jobs get a **composed description** rebuilt from hiring.cafe's structured facets (summary
→ responsibilities → requirements → compensation → benefits), since the raw prose isn't reachable for the
keyword path. A composed one is **upgraded to the real prose** the first time an /org/ scan or account
check re-sees that posting — and never the other way round. Status is set by explicit expiry, disappearance (not re-seen in 14 days), or the on-demand
**Verify open** action (re-checks every open posting's URL in scope and closes those that 404/410). "Hide
old" reversibly removes a feature's old jobs (restorable).

### Fetch New Jobs + live activity feed

Each search view has a **Fetch New Jobs** button that runs all of that search's sources in the
background. **Every** fetch — manual or scheduled — streams to one live activity feed shared by all
open dashboards: a progress bar, a running **"new jobs found" counter** that climbs as sources finish,
and a **toast notification** with the totals on completion. A tab opened mid-fetch catches up via a
snapshot. It scrapes every keyword across all pages (per the search's depth), so it can take a while.
A **5-minute cooldown** per search guards against hammering sites; clicking during cooldown lets you
override. New postings are matched and delivered (realtime searches) right away; historical dupes are
skipped. Scheduled crons and the manual Fetch use the **exact same path** and broadcast to the same
feed, so identical pagination + filters apply to both.

A fetch shows its **prominent** progress bar only on its own screen (its monitoring tab, or — for an
account check — its detail view). Fetches running **elsewhere** appear in a compact **top-right dock**,
each tagged with its type (**Client Monitoring** / **Account Monitoring** / **Account Checking**) and a
mini progress bar; click one to jump to it. So a watchlist refresh never intrudes on the Account Checking
screen, but you can still watch it from anywhere. Watchlist/account-check progress is reported per
**account** (e.g. `1,247/4,575 accounts`), not per internal batch.

**Auto-fetch schedule:** each search's cadence (hourly → daily) is set per-search in the editor and
saved as `refreshCron`; the view shows a live **"next auto-fetch in …" countdown**. Client/search
names may contain spaces.

### Graceful start & shutdown

The HTTP server starts listening **immediately**; the heavy init (load config, schedule, backfill,
resume) runs after and flips a `ready` flag, so the dashboard shows a **startup loading screen**
(`/api/ready`) instead of a frozen window while a large DB backfills. A **"Shut down"** button in the
sidebar (and **Ctrl+C** / SIGTERM) triggers a graceful shutdown: in-flight account checks are marked
**paused** (their progress is already persisted), cron schedules stop, the Playwright browsers and
server close, and the process exits — behind a **shutdown loading screen**. On the next start, any
**paused account check auto-resumes** (cached domains return instantly, so it picks up where it left
off). Match writes are committed per-fetch, so nothing in flight is lost.

## Account Check (CSV of company domains → are they hiring?)

The **Account Check** section answers "which of my target accounts are hiring for this role?"
Every check is **saved, named, and searchable** — runs continue server-side (independent of the
browser tab) and can be stopped, re-opened, and exported at any time.

**Domain-based (deterministic).** Upload a CSV with a **domain column** and each row is looked up on
hiring.cafe's **`/org/<domain>`** page directly — no name guessing, no homonym risk. Inputs are
normalized to the bare registrable domain (`normalizeOrgDomain` strips scheme, `www`, paths and common
job/careers subdomains; ccTLD-safe), so `https://www.stripe.com/careers` and `jobs.stripe.com` both
resolve to `stripe.com`. Upload **normalized bare domains** for the most accurate results. All of that
company's openings are pulled, then filtered **locally** by your role keywords / date / location.
Full job descriptions are scraped for **every** matched role — there is no opt-in checkbox any more
(one extra page fetch per matched role). The description rides along in the live table (expand a
role) and in the CSV export's `description` column. There is **no cap by default**: set
`ACCOUNT_DESC_MAX=<n>` if you want to bound the fetches per run.

1. **+ New check** → name it, upload a CSV of **company domains** (one bare domain per line, or a
   `domain`/`website` column), and set role keywords + filters (**country** dropdown, remote,
   posted-within). Domains are normalized to the bare registrable domain (scheme/www/path and common
   job/careers subdomains stripped, ccTLD-safe), so `https://www.stripe.com/careers` becomes
   `stripe.com`.
2. For each domain we hit hiring.cafe's deterministic **`/org/<domain>`** page (the canonical
   employer entity, no name guessing), pull all of that company's openings, then apply your filters
   with the same matcher the dashboard uses. The **country** filter is a local post-filter on each
   job's location, so a US check won't surface London/India roles; switching country re-filters
   instantly from cache. Optionally scrape each matched role's full description.
3. The detail view shows the **search parameters**, a live progress bar, and a results table that
   **builds row-by-row in real time** as the run progresses — each opening with the **matched
   company name**, role, location, status, and apply URL.
4. **Stop** anytime (queued domains skip; an in-flight fetch winds down between pages — partial
   results are kept), **Export CSV**, or **Delete**. The saved-search list is filterable by name
   and shows each check's status + hiring counts.

Deterministic on the company's domain — upload normalized bare domains for the most accurate
results. Saved checks persist in the
`account_searches` table (params + counters + the growing results); a `running` row left behind
by a restart is automatically marked `stopped` on boot. Every checked company's openings are also
upserted into the main `raw_jobs` table (no client matches are created), so they're visible, editable,
and exportable in the **Jobs database** admin view.

## Admin (jobs database)

The **Jobs database** view manages `raw_jobs` directly. Filter by free-text (role / company / domain /
URL), source, open/closed, matched-or-not, posted-within, **seniority**, **has-description / no-description**,
and **Matched by** — the search, watchlist, **or saved Account Check** that produced the jobs — plus the
full **Advanced filter** builder. Monitors attribute via the `matches` table; Account Checks stamp the
jobs their run **newly inserts** into `job_origins` (`ac:<check-id>`), so a bad check's rows can be
isolated and bulk-cleaned without touching pre-existing data (deleting a saved check removes its tags;
the jobs stay). This makes it the cleanup surface: isolate a bad run from any feature, then bulk-fix or
delete exactly those rows. Then:
- **Edit** any record in a drawer — title, company, domain, location, state, status, remote, posted-at,
  apply URL, and the scraped **description** (`PATCH /api/admin/jobs/:id`).
- **Delete** one record (cascades its matches) or **bulk delete** by selection or the current filter.
- **Bulk** set open/closed by selection or filter; **Export CSV** of the whole filtered set
  (`GET /api/admin/jobs/export`, 20 columns incl. the full JD, detected technologies, and the
  hiring.cafe enrichment — seniority, commitment, workplace type and salary). New columns are
  **appended**, never inserted, so a saved column mapping keeps working.

The bulk endpoints are **fail-closed**: a filter with an unknown key or a malformed advanced-filter
tree is rejected with 400 (never silently widened), and a filter that matches *everything* requires an
explicit `all: true` in the body — so a filter that fails to round-trip can never be mistaken for
"delete the whole database".

Endpoints: `GET /api/admin/jobs` (filtered + paginated), `GET /api/admin/jobs/:id`,
`PATCH`/`DELETE /api/admin/jobs/:id`, `POST /api/admin/jobs/bulk-delete`, `POST /api/admin/jobs/bulk-status`.

## How it works

```
one standardized search → materialize onto each source → adapters
  (craigslist | browser: simplyhired/hiringcafe/hcorg[/org/<domain>]
   | direct ATS: greenhouse/lever/ashby/smartrecruiters/personio/workable/recruitee
   | remote boards: remoteok/weworkremotely)
  → normalize → raw_jobs (SQLite, dedup by source+external_id)
  → matcher (exclude words/companies · keyword any/all · match-in · seniority ·
             remote · date-posted → match_reason)
  → matches (dedup by job+client) → dashboard + per-search webhook (batched)
```

- **Storage:** `node:sqlite` (built into Node ≥22.5 — no native build). DB lives in
  `data/signals.db`; access is isolated in `src/db.ts` (swap point for Postgres/Neon).
- **Scheduling:** `node-cron`, one job per search (default hourly) running all its sources,
  plus a daily 3am retention-purge job.
- **Dedup:** `raw_jobs UNIQUE(source, external_id)` and `matches UNIQUE(job_id, client)`, plus a
  **canonical `dedup_key`** (the apply **URL**, lowercased; falls back to `source:id`) so the *same*
  posting isn't stored twice — e.g. one role reached via both a keyword search and an `/org/` scan, or
  two listings pointing at the same apply URL. (hiring.cafe's `collapse_key` is deliberately **not**
  used as the key: it's company-level, so it would collapse *all* of a company's roles onto one row.)
  `upsertJob` skips a job whose `dedup_key` already exists under another row (app-wide, always on), and
  the dashboard's **Remove duplicates** button (`POST /api/jobs/dedupe`) collapses any pre-existing
  dupes — keeping one row per posting and re-pointing matches onto it so history is kept.
- **Org-scoped matching (multi-tenant isolation):** an `/org/<domain>` row (`hcorg`) only matches a
  client that actually watches that domain — a watchlist's targets, or a search's own **Org domains** —
  so a company you pulled once via Account Check or a watchlist never leaks into unrelated keyword
  searches and inflates their counts. A search can deliberately opt back in with **Include companies
  tracked elsewhere** (`includeOrgJobs`); watchlists are always strictly domain-scoped.
- **Search-row isolation too:** a hiring.cafe *keyword-search* row skips local keyword filtering only
  for the client whose own query fetched it (hiring.cafe already filtered server-side for that exact
  searchState). Every **other** client must pass its own keyword/geo refinement to match the row —
  over the title, company, location **and the stored job description** — so one search's results never
  bleed wholesale into another search's tab. Existing matches are never retro-pruned by this
  (best-effort phrase matching must not delete what the server legitimately matched).
- **Scoped maintenance:** Hide-old / Restore / Verify (and their preview counts) act on exactly what
  the tab shows — one search/watchlist, or every monitor of the active kind — never silently spanning
  both Client and Account Monitoring.

## Webhook payloads

There are **two** payloads, versioned independently. Branch on the `event` field (also sent as the
`X-HyperSignal-Event` header):

| Event | Schema | What it is |
|---|---|---|
| `matches.new` | `schema_version: 2` | new job matches from a client search / watchlist / account check |
| `signals.new` | `schema_version: 1` | new company signals from the 13 producers |

### `matches.new` — new job matches

Payload **schema v2** (`schema_version: 2`, also sent as the `X-HyperSignal-Schema` header).
Each signal carries the rich hiring.cafe data when available — company domain, salary, seniority,
company firmographics, and job-description content — so it's an actionable signal, not just a title +
link. The full scraped `description` is present for org/watchlist + account-check matches; every
hiring.cafe signal also carries the structured `requirements_summary` + `role_activities` (free, from
the results payload). Enrichment fields are `null` for local-source (Craigslist/SimplyHired) jobs.

```json
{
  "event": "matches.new",
  "schema_version": 2,
  "client": "hire4less",
  "delivery_id": "1f9c…",
  "batch": { "index": 1, "total": 1, "size": 100 },
  "count": 12,
  "total_count": 12,
  "signals": [
    {
      "id": "...", "title": "Customer Support Specialist", "company": "Acme Co",
      "company_domain": "acme.com",
      "location": "Austin, TX, United States", "state": "TX", "remote": false,
      "status": "open", "url": "https://jobs.acme.com/cs-specialist", "source": "hiringcafe",
      "posted_at": "2026-06-24T00:00:00.000Z", "first_seen_at": "2026-06-25T09:55:33.712Z",
      "matched_at": "2026-06-25T09:55:34.001Z",
      "match_reason": "corporate · geo:TX",
      "technologies": ["React", "Kubernetes"],
      "description": "Full scraped JD text — present for org/watchlist + account-check matches…",
      "requirements_summary": "…", "role_activities": "…",
      "seniority": "Entry Level", "years_experience_min": 0, "job_category": "Customer Service",
      "commitment": "Full Time", "workplace_type": "Onsite",
      "visa_sponsorship": false, "security_clearance": "None",
      "compensation": { "min": 45000, "max": 55000, "currency": "USD", "period": "yearly" },
      "company_info": { "industry": "Software", "employees": 320, "founded": 2014,
                        "org_type": "private", "funding_type": "series b", "funding_year": 2022 }
    }
  ]
}
```

`count` is signals in this batch; `total_count` is the whole delivery. `posted_at` can be
null (some sources don't expose it), so each signal also carries **`first_seen_at`** — when
we first ingested it — as a reliable fallback timestamp. `status` is `open`/`closed`.

**Nullable fields to handle.** `compensation.currency` **can be `null`** — we deliver the currency
the source actually stated and never substitute `"USD"`, because an invented currency writes a wrong
number into a CRM and nobody catches it. Treat a null currency as "amount known, unit unknown".
`compensation` itself is null when no pay was published, and `posted_at`, `company_domain`,
`description` and every enrichment field can be null too.

**`source` values.** The payload carries a **coarsened** source, not the raw database value:
`delivery.ts` keeps only the part before the first colon and folds `hcorg` into `hiringcafe`. So the
complete set a webhook consumer can ever receive is these six, and **plain equality is correct** —
you will never see a city or an ATS vendor here:

| Value in the payload | Covers |
|---|---|
| `hiringcafe` | a hiring.cafe keyword search **and** a company pulled by domain via `/org/<domain>` (stored as `hcorg`, delivered as `hiringcafe`) |
| `ats` | any direct ATS board — the vendor and company slug are stripped |
| `craigslist` | Craigslist — the city is stripped |
| `simplyhired` | SimplyHired |
| `remoteok` | the free RemoteOK feed |
| `weworkremotely` | the free WeWorkRemotely feed |

The finer-grained originals (`hcorg`, `craigslist:<city>`, `ats:<vendor>:<slug>` — vendors
`greenhouse`, `lever`, `ashby`, `workable`, `recruitee`, `smartrecruiters`, `personio`) exist ONLY in
the `raw_jobs.source` column. Both the webhook **and both CSV exports** coarsen it through the same
`publicSource()` helper (`src/payload.ts`), so a rule keyed on `ats:greenhouse` or `craigslist:austin`
matches nothing in a downloaded file. This paragraph previously claimed the CSV kept the detail; it
does not, and never did — query the database directly if you need the vendor.

### `signals.new` — new company signals

Payload **schema v1** (`schema_version: 1`, `X-HyperSignal-Event: signals.new`). This is what all 13
producers emit, delivered per client/watchlist and batched the same way as `matches.new`.

```json
{
  "event": "signals.new",
  "schema_version": 1,
  "client": "target-accounts",
  "delivery_id": "8ad2…",
  "batch": { "index": 1, "total": 1, "size": 100 },
  "count": 3,
  "total_count": 3,
  "signals": [
    {
      "signal_type": "funding-form-d",
      "signal_category": "funding",
      "evidence_rank": 100,
      "title": "Raised (Form D) — filed 2026-07-15",
      "company": "Globex", "company_domain": "globex.com",
      "url": "https://www.sec.gov/Archives/edgar/data/…",
      "detail": { "form": "D", "date": "2026-07-15", "accession": "0001234567-26-000123", "cik": "0001234567" },
      "observed_at": "2026-07-15",
      "first_seen_at": "2026-07-16T04:12:08.551Z"
    }
  ]
}
```

- **`signal_type`** is the exact producer-specific type and never changes value — branch on it
  safely. All **27** current types:

  | | | |
  |---|---|---|
  | `velocity-spike` | `velocity-location` | `velocity-repost` |
  | `dns-mx-changed` | `dns-tool-added` | `dns-tool-removed` |
  | `ats-switched` | `tech-added` | `tech-removed` |
  | `subdomain-new` | `funding-form-d` | `filing-8k` |
  | `filing-s1` | `ch-share-allotment` | `app-published` |
  | `app-stale` | `news-funding` | `news-layoffs` |
  | `news-leadership` | `news-expansion` | `news-partnership` |
  | `news-launch` | `gdelt-funding` | `warn-layoff` |
  | `ph-launch` | `ads-started` | `ads-stopped` |

  The authoritative list — every type with its label, category and evidence rank — lives in
  `src/signals/taxonomy.ts` and is served live at **`GET /api/signals/taxonomy`**. Read it from
  there rather than hard-coding this table if you want to stay current.
- **`signal_category`** is the cross-source *meaning*, so one branch handles a raise however it was
  found: a US Form D, a UK SH01 and a press report all carry `"funding"`. Categories: `funding`,
  `corporate`, `layoffs`, `launch`, `expansion`, `hiring`, `leadership`, `partnership`, `tooling`,
  `marketing`, `quiet`, `other`.
- **`evidence_rank`** says how hard the evidence is: official filing `100` > our own direct
  observation `70` > curated feed `40` > press `20` > unknown `10`. Use it to decide whether to act
  or wait for confirmation.
- **How the signal was attached to the company** is a separate question from how strong it is, and
  the taxonomy answers it per type (`attribution`, served at `GET /api/signals/taxonomy`).
  `direct` (14 types) means we observed the company's OWN domain — DNS, their site, their job
  boards, their app or ad listings — so there is nothing to mis-attribute. `name` (13 types) means
  we searched a third-party corpus for the company's NAME: news, GDELT, SEC EDGAR, UK Companies
  House, state WARN lists, Product Hunt. The matchers are deliberately conservative (whole-word for
  free text, prefix-anchored for registry names), but a name match can still be wrong, and the
  dashboard labels those rows "name match" for that reason. Treat a `name` signal as a lead to
  confirm, not a fact.
- `detail` is producer-specific JSON (or `null`); `url`, `company`, `company_domain` and
  `observed_at` can be null. `first_seen_at` is always present, and always a full ISO instant.
- **`observed_at` is passed through EXACTLY as the source supplied it — parse it defensively.** It
  is the event's own date, not a timestamp we generate, so its shape follows the source: SEC EDGAR
  and state WARN lists give a bare `YYYY-MM-DD` (no time, no zone), while news and GDELT items
  carry a full instant. A consumer that assumes ISO-8601-with-zone will mis-parse the filing dates,
  which are exactly the ones worth acting on. Sort and compare on the DATE.
- **Additive-only under v1:** new fields may appear without a version bump. Renaming or removing one
  requires `schema_version: 2`. The feed's on-screen grouping of duplicate reports is a *display*
  feature only — webhooks always deliver every signal individually.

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

A **How it works** panel is available from the sidebar (it starts collapsed — nothing shows it on
load), and key controls carry inline tooltips — so it's clear what every action does before you
take it.

## Known limits (v1)

- **Company-velocity signal needs company names**, which Craigslist/RSS list views
  don't include — it's populated mainly by ATS sources. Add `ats` boards (or fetch
  Craigslist detail pages) to enrich it.
- **Posted dates:** every source provides them except **Craigslist** (its static search
  list omits the date — only the posting's detail page has it) and occasionally
  **SimplyHired** (parsed from the card's date chip when present). Missing dates show as "—".
- **Indeed/LinkedIn/ZipRecruiter** stay off until a paid unblocker is configured.
- HN Algolia OR-queries are weak (Algolia treats the query as text); low yield.
