<div align="center">

<img src="web/logo.svg" alt="" width="64" height="64">

# HyperSignal

**Watch companies. See what changed. Reach them while it still matters.**

A sales-signal radar that runs on your own machine. Give it a list of companies you sell to, and
it tells you when something moves: they started hiring, raised money, switched tools or laid
people off. You see it on a dashboard and over webhooks.

Every source it reads is free and public.

[![Release](https://img.shields.io/badge/release-alpha%202-0f766e)](#project-status)
[![Licence](https://img.shields.io/badge/licence-Apache%202.0-0f766e)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.5-0f766e)](#requirements)

[hypersignal.theascension.company](https://hypersignal.theascension.company)

</div>

---

## What it watches

Give it company domains. Thirteen independent readings run against each one, producing 27 kinds of
signal, grouped here into the eight things you would actually act on.

| | |
|---|---|
| **Hiring** | Every open role, across ~40 job boards and applicant-tracking systems at once |
| **Hiring velocity** | Posting accelerating, a genuinely new location, a role advertised over and over |
| **Funding** | SEC filings, UK Companies House filings, funding news worldwide |
| **Layoffs** | Official WARN notices |
| **Tooling** | Website tech-stack changes, DNS and email-tool changes, a switch of hiring system |
| **Growth** | New subdomains, mobile apps published or gone stale, Product Hunt launches |
| **Marketing** | Meta ad activity starting or stopping |
| **News** | Company news, expansions, leadership changes, partnerships |

Each one works two ways:

- **Watch continuously.** It re-checks on a schedule and reports only what *changed* since last
  time, so a brand-new list doesn't bury you in history.
- **Check once.** Upload a CSV of domains, get a facts grid, export it. No monitoring, no waiting.

## Why it costs nothing to run

It reads public pages and open data: job boards, SEC EDGAR, Companies House, GDELT, Google News,
state WARN registries, the App Store and Google Play, Product Hunt, the Meta Ad Library, and
companies' own websites and careers pages.

No account to create, no key to buy. One optional source, UK Companies House, takes a free API key if
you want it. Everything else works without one, and for very long lists you can
[add your own proxies](#watching-thousands-of-companies).

## Requirements

**Node 22.5 or newer.** It stores data in SQLite through Node's own built-in driver, which arrives
in 22.5. macOS, Linux and Windows.

**Chrome or Edge** for the few pages that need a real browser. If you have neither, or want the
SimplyHired source (it uses Firefox), run this once after installing:

```bash
npx playwright install chromium firefox
```

## Run it

```bash
git clone https://github.com/athm793/HyperSignal-Hiring.git
```
```bash
cd HyperSignal-Hiring && npm install && npm start
```

Then open **http://localhost:4000**.

Nothing is fetched until you add a monitor and either press Fetch or let its schedule fire.

```bash
npm run cycle
```
Runs one fetch cycle and exits, without starting the dashboard. Useful from a cron job.

## Watching thousands of companies

Job sites limit how many pages one internet address may read, so on your own connection a list of
several thousand companies takes hours. Proxies you rent or run yourself remove that limit: HyperSignal
reads through all of them side by side.

Open **System → Proxies**, choose **Add proxies** and paste your provider's list, one per line:

```text
host:port
host:port:user:password
http://user:password@host:port
socks5://user:password@host:port
```

Each one is tested straight away against the site it is needed for. After that they look after
themselves: every proxy has its own pace and slows down alone when a site pushes back, a refused page is
tried again through another one, and a proxy that stops working is rested and retried later.

- **How many you can add:** up to 5,000, HTTP, HTTPS or SOCKS5. One rotating address works too: raise
  **Pages at once per proxy** to the number of connections your plan allows.
- **What goes through them:** hiring.cafe, company job boards, Craigslist, SimplyHired, the remote-job
  boards, Google News, the app stores, the Meta Ad Library and company websites.
- **What never does:** your webhooks, and the public registries and open APIs that set their own rate
  per user (SEC EDGAR, Companies House, GDELT, WARN notices, certificate logs, Product Hunt).
- **If they all stop working,** fetches stop and say so. Your own address is used only if you tick
  **Use my own connection when every proxy fails**.
- **Pages at once in total:** 200, set by `PROXY_MAX_CONCURRENCY` in `.env`. Raise it on a fast machine.

A SOCKS5 proxy with a password can't be used for the pages that need a browser, because browsers can't
log in to one. An HTTP proxy with a password can.

## Where your data lives

On your machine. Everything goes into one SQLite file at `data/signals.db`, and the companies you
watch are plain YAML in `clients/`. There is no service behind this, no telemetry and no account,
and the dashboard binds to localhost.

If you add proxies, their logins are kept in that same file, unencrypted, and are never shown again in
the dashboard.

Two things leave your machine. Lookups go to the sources above, and carry the company or search they
are about. Webhook deliveries go to the URLs you enter, and their exact payloads are documented in
[`docs/webhooks.md`](docs/webhooks.md).

Requests name the app, not you. If SEC or another public registry starts refusing them, set
`CONTACT_EMAIL` in `.env`: those registries like to know how to reach a caller, and only they receive it.

## If jobs show up in the Jobs database but not under Monitoring

Those two screens read different things: the Jobs database shows every stored posting, while the
monitoring tabs show only postings a monitor claimed. Several different causes look identical on
screen, so there is a script that names the one you actually hit.

```bash
node scripts/diagnose-monitors.mjs
```

It reads the database read-only, prints your monitors and what each one can match, and for recent
unmatched jobs says which rule rejected them.

## Configuring it

Most of it happens in the dashboard. Beyond that, `.env.example` lists every environment variable
the code reads, each commented out and showing its real default, so an untouched copy changes
nothing. Copy it to `.env` and uncomment only what you want to change.

## Project status

**Alpha 2.** It runs daily against real data and everything above works. The shape of it, plainly:

- It runs **on your computer**, not a server. Close the laptop and scheduled checks stop until you
  open it again.
- Several signals are **best-effort by nature.** They read public pages that can change shape or
  rate-limit. When a reading fails, the app reports that it could not tell, rather than a confident
  "no". That distinction is deliberate and load-bearing throughout.
- Reading each company's own job board is optional and **slow to start**: every company is checked
  once before the first job is fetched. The app says so where you switch it on.
- One monitor watches up to **10,000 companies**. Past that, split it. It refuses rather than
  quietly dropping the rest.

## Contributing

Issues and pull requests welcome. Two things worth knowing:

- `npm test` and `npm run typecheck` both have to pass.
- Tests here pin behaviour that was **measured**, not assumed. If you fix a bug, its test should
  fail when the fix is reverted.

To look for shared hosts that still pass employer detection, run
`npx tsx scripts/preview-domains.mts`. It reads one page of the free US sample
from The [Jobs API](https://thejobsapi.com/) and prints domains associated with
more than one employer name. Review those by hand, since brand names can vary.
The check needs no key and never opens the signals database.

## Licence

[Apache 2.0](LICENSE). Commercial use, modification and distribution permitted, with an explicit
patent grant.
