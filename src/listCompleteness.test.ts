// A live posting must never be marked closed, and a gone one must not stay open for ever.
//
// Everything here runs the real pipeline (runClientSources → adapters → upsertJob → dbSweepClosed) over
// a stubbed network, moving the clock by ageing the stored timestamps. Run: npm test
process.env.HC_TRANSPORT = "http";
process.env.HC_COOLDOWN_MS = "0";
process.env.HC_RAMP_AFTER = "1";
process.env.HCORG_CHUNK = "1";
process.env.FETCH_SOURCE_CONCURRENCY = "1";
import { test, after } from "node:test";
import assert from "node:assert/strict";

const { db, dbSweepClosed, dbRenameClient, dbLastFetchStart, dbUpsertClientConfig, dbPurgeRuns } = await import("./db.ts");
const { runClientSources } = await import("./ingest.ts");
const { requestFetchStop, clientKey } = await import("./fetchBus.ts");
const { buildFetchTimers, startSchedules, stopSchedules, nextFetchAt } = await import("./scheduler.ts");
const { setGateProfile } = await import("./sources/hcGate.ts");
type Client = Parameters<typeof runClientSources>[0];
setGateProfile("aggressive");

type Org = { live: number[]; status?: number; says?: number; props?: unknown };
let orgs: Record<string, Org> = {};
let search: { live: number[]; status?: number; body?: string } = { live: [] };
let asked: string[] = [];
let boards: Record<string, number> = {};   // greenhouse slug → HTTP status, 200 = three postings
let onAsk: ((url: string) => void) | null = null;
const page = (props: unknown) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props } })}</script>`;
const hit = (dom: string, n: number, extra = {}) => ({ id: `${dom}-${n}`, apply_url: `https://${dom}/jobs/${n}`, job_information: { title: `Engineer ${n}` },
  v5_processed_job_data: { company_name: dom.split(".")[0], core_job_title: `Engineer ${n}` }, ...extra });
const PER = 25;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL) => {
  const u = new URL(String(input)); asked.push(u.href); onAsk?.(u.href);
  const n = Number(u.searchParams.get("page") ?? 0);
  const gh = /greenhouse\.io\/v1\/boards\/([^/]+)\//.exec(u.href);
  if (gh && boards[gh[1]!] === 200) return new Response(JSON.stringify({ jobs: [1, 2, 3].map((i) => ({ id: i, title: "Clerk", absolute_url: `https://boards.example/${gh[1]}/${i}`, company_name: gh[1] })) }));
  if (gh && boards[gh[1]!]) return new Response("{}", { status: boards[gh[1]!] });
  if (u.hostname !== "hiring.cafe") return new Response("{}", { status: 404 });
  const m = /^\/org\/(.+)$/.exec(u.pathname);
  if (m) {
    const o = orgs[m[1]!];
    if (!o) return new Response(page({ notInDatabase: true }));
    if (o.status) return new Response("x", { status: o.status });
    if (o.props) return new Response(page(o.props));
    return new Response(page({ initialJobs: o.live.slice(n * PER, (n + 1) * PER).map((i) => hit(m[1]!, i)), totalJobs: o.says ?? o.live.length }));
  }
  if (search.status) return new Response(search.body ?? "x", { status: search.status });
  if (search.body) return new Response(search.body);
  return new Response(page({ ssrHits: search.live.slice(n * PER, (n + 1) * PER).map((i) => hit("search.example", i)) }));
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const watch = (name: string, domains: string[]) => ({ name, active: true, kind: "watchlist", search: { keywords: [], orgDomains: domains, useAts: false, searchDepth: "deep" }, delivery: { mode: "realtime" } }) as unknown as Client;
const query = (name: string, more = {}) => ({ name, active: true, kind: "search", search: { keywords: ["engineer"], searchDepth: "deep", ...more }, delivery: { mode: "realtime" } }) as unknown as Client;
const age = (days: number) => {
  db.prepare("UPDATE raw_jobs SET last_seen_at = datetime(last_seen_at, ?)").run(`-${days} days`);
  db.prepare("UPDATE source_fetches SET last_ok_at = datetime(last_ok_at, ?)").run(`-${days} days`);
  db.prepare("UPDATE deep_reads SET at = datetime(at, ?)").run(`-${days} days`);
};
const count = (status: string, like: string) => (db.prepare("SELECT COUNT(*) c FROM raw_jobs WHERE status = ? AND url LIKE ?").get(status, `https://${like}/%`) as { c: number }).c;
const run = (c: Client, scheduled = true) => runClientSources(c, [c], undefined, { scheduled });
const lastRun = () => db.prepare("SELECT error, warnings FROM fetch_runs ORDER BY id DESC LIMIT 1").get() as { error: string | null; warnings: string | null };
const clean = () => { for (const t of ["matches", "raw_jobs", "source_fetches", "deep_reads", "fetch_runs", "ats_boards"]) db.exec(`DELETE FROM ${t}`); orgs = {}; boards = {}; search = { live: [] }; asked = []; onAsk = null; };
/** `days` days of one scheduled run a day, each followed by the 3am sweep. */
async function daily(c: Client, days: number) { for (let d = 0; d < days; d++) { age(1); await run(c); dbSweepClosed(); } }

test("three weeks of clean daily runs close nothing that is still listed", async () => {
  clean();
  orgs = { "alpha.com": { live: range(60) } }; search = { live: range(60) };
  const w = watch("w1", ["alpha.com"]), q = query("q1");
  await run(w, false); await run(q, false);
  await daily(w, 21); await daily(q, 21);
  assert.equal(count("open", "alpha.com"), 60, "a company with three pages keeps all its postings");
  assert.equal(count("open", "search.example"), 60, "and so does a search");
});

test("scheduled runs still stop early, and read the whole list once a week", async () => {
  clean();
  orgs = { "alpha.com": { live: range(60) } };
  const w = watch("w1", ["alpha.com"]);
  await run(w, false);
  asked = []; age(1); await run(w);
  assert.ok(asked.length < 3, `an ordinary day stops at known postings, asked ${asked.length}`);
  asked = []; age(7); await run(w);
  assert.equal(asked.length, 3, "a week later it reads all three pages");
});

test("a posting that was taken down does close, even if only one fetch ever saw it", async () => {
  clean();
  orgs = { "alpha.com": { live: range(60) } };
  const w = watch("w1", ["alpha.com"]);
  await run(w, false);
  orgs["alpha.com"]!.live = range(40);
  await daily(w, 21);
  assert.equal(count("open", "alpha.com"), 40);
  assert.equal(count("closed", "alpha.com"), 20);
});

test("a blocked, failing or removed company keeps its postings while its neighbours are read", async () => {
  for (const status of [403, 500]) {
    clean();
    orgs = { "alpha.com": { live: range(5) }, "bravo.com": { live: range(5) } };
    const w = watch("w1", ["alpha.com", "bravo.com"]);
    await run(w, false);
    orgs["bravo.com"]!.status = status;
    await daily(w, 16);
    assert.equal(count("open", "bravo.com"), 5, `HTTP ${status} is not "gone"`);
    assert.match(lastRun().warnings ?? "", /bravo\.com/, "and the run says which company it could not read");
  }
  clean();
  orgs = { "alpha.com": { live: range(5) }, "bravo.com": { live: range(5) } };
  await run(watch("w1", ["alpha.com", "bravo.com"]), false);
  await daily(watch("w1", ["alpha.com"]), 16);
  assert.equal(count("open", "bravo.com"), 5, "nobody looked at it any more, so nobody can say it is gone");
});

test("an outage or a page without data is a failed run, not an empty one", async () => {
  for (const bad of [{ status: 500 }, { status: 403 }, { body: "<html>We'll be right back</html>" }]) {
    clean();
    search = { live: range(5) };
    const q = query("q1");
    await run(q, false);
    search = { live: [], ...bad };
    age(15); await run(q); dbSweepClosed();
    assert.equal(count("open", "search.example"), 5, JSON.stringify(bad));
    assert.match(lastRun().error ?? "", /Nothing could be read/, "Fetch history must not show it as ok");
  }
});

test("a search limited to recent postings never closes one for getting old", async () => {
  clean();
  search = { live: range(10) };
  const q = query("q1", { datePostedDays: 7 });
  await run(q, false);
  search.live = range(5);
  await daily(q, 16);
  assert.equal(count("open", "search.example"), 10);
});

test("Stop ends a long search between pages, and closes nothing it did not read", async () => {
  clean();
  search = { live: range(1000) };
  const q = query("q1");
  onAsk = () => { requestFetchStop(clientKey("q1")); };
  await run(q, false);
  assert.ok(asked.length <= 12, `one wave of pages, not all 40: asked ${asked.length}`);
  onAsk = null; clean();
  orgs = { "alpha.com": { live: range(5) }, "bravo.com": { live: range(5) } };
  const w = watch("w1", ["alpha.com", "bravo.com"]);
  await run(w, false);
  age(15); onAsk = () => { requestFetchStop(clientKey("w1")); };
  const r = await run(w);
  dbSweepClosed();
  assert.equal(r.stopped, true);
  assert.equal(count("open", "bravo.com"), 5);
});

test("a posting that was expired and came back stays open", async () => {
  clean();
  const { upsertJob } = await import("./db.ts"); const { makeJob } = await import("./normalize.ts");
  const j = (expired: boolean) => makeJob({ source: "hcorg", externalId: "back", title: "T", company: "C", location: null, url: "https://back.example/1", status: expired ? "closed" : "open",
    expiresAt: expired ? new Date(Date.now() - 86400e3).toISOString() : null, raw: {} } as Parameters<typeof makeJob>[0]);
  upsertJob(j(true)); upsertJob(j(false)); dbSweepClosed();
  assert.equal(count("open", "back.example"), 1);
});

test("renaming a monitor carries its lists along, so gone postings can still close", async () => {
  clean();
  orgs = { "alpha.com": { live: range(5) } };
  await run(watch("old name", ["alpha.com"]), false);
  db.exec("DELETE FROM clients WHERE name IN ('old name', 'new name')");
  dbUpsertClientConfig("old name", "{}"); dbRenameClient("old name", "new name", "{}");
  orgs["alpha.com"]!.live = range(3);
  await daily(watch("new name", ["alpha.com"]), 16);
  assert.equal(count("closed", "alpha.com"), 2);
});

test("an interval counts from the last fetch, not from the last restart", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-01-10T00:00:00Z") });
  const c = { name: "i", active: true, schedule: { mode: "interval", every: 1, unit: "day" } } as unknown as Client;
  const H = 3600e3; let fired = 0;
  const [due] = buildFetchTimers(c, () => { fired++; }, Date.now() - 23 * H);
  assert.equal(due!.next!()! - Date.now(), 1 * H, "23 of the 24 hours already passed");
  t.mock.timers.tick(1 * H); assert.equal(fired, 1);
  t.mock.timers.tick(24 * H); assert.equal(fired, 2, "then the full period again");
  due!.stop();
  const [late] = buildFetchTimers(c, () => { fired++; }, Date.now() - 90 * H);
  assert.equal(late!.next!()! - Date.now(), 60_000, "overdue: soon, but not in the middle of starting up");
  late!.stop();
});

test("the countdown shows the schedule that is really armed", () => {
  const c = { ...watch("sched", ["alpha.com"]), schedule: { mode: "recurring", times: ["09:00"], days: "daily" } } as unknown as Client;
  try {
    startSchedules([c]);
    const at = nextFetchAt("sched")!;
    assert.equal(new Date(at).getHours(), 9); assert.equal(new Date(at).getMinutes(), 0);
    assert.equal(nextFetchAt("someone else"), null);
  } finally { stopSchedules(); }
});

test("run history is pruned, but each monitor's newest run stays for its interval to count from", () => {
  clean();
  const ins = db.prepare("INSERT INTO fetch_runs (fetch_key, client, kind, started_at) VALUES ('k', 'slow', 'search', datetime('now', ?))");
  dbUpsertClientConfig("slow", "{}");
  ins.run("-90 days"); ins.run("-60 days");
  assert.equal(dbPurgeRuns(30), 1);
  assert.ok(Math.abs(Date.now() - dbLastFetchStart("slow")! - 60 * 86400e3) < 5000);
  db.exec("DELETE FROM clients WHERE name = 'slow'");
  assert.equal(dbPurgeRuns(30), 1, "and a deleted monitor leaves nothing behind");
});

test("two readings close together, then two weeks switched off: nothing closes", async () => {
  clean();
  orgs = { "alpha.com": { live: range(3) } };
  const w = watch("w1", ["alpha.com"]);
  await run(w, false);
  db.exec("UPDATE raw_jobs SET last_seen_at = datetime(last_seen_at, '-30 minutes')");
  await run(w, false);
  age(15); dbSweepClosed();
  assert.equal(count("open", "alpha.com"), 3);
});

test("a list shown only in part, or an error page with data in it, is not the whole list", async () => {
  for (const change of [{ live: range(25), says: 100 }, { live: [], props: { statusCode: 404 } }]) {
    clean();
    orgs = { "alpha.com": { live: range(100) } };
    const w = watch("w1", ["alpha.com"]);
    await run(w, false);
    orgs["alpha.com"] = change;
    await daily(w, 16);
    assert.equal(count("open", "alpha.com"), 100);
    const said = db.prepare("SELECT COALESCE(warnings, '') || COALESCE(error, '') AS t FROM fetch_runs").all() as { t: string }[];
    assert.ok(said.some((r) => /alpha\.com/.test(r.t)), "and the history says so");
  }
});

test("a job board that is taken down closes its postings for every monitor that watched it", async () => {
  clean();
  boards = { acmecorp: 200 };
  const m = (n: string) => { const c = watch(n, ["acmecorp.com"]); (c.search as { useAts: boolean }).useAts = true; return c; };
  const a = m("A"), b = m("B");
  await run(a, false); await run(b, false);
  assert.equal(count("open", "boards.example"), 3);
  boards = {};
  for (let d = 0; d < 20; d++) { age(1); db.exec("UPDATE ats_boards SET checked_at = datetime(checked_at, '-1 day')"); await run(a); await run(b); dbSweepClosed(); }
  assert.equal(count("closed", "boards.example"), 3);
});

test("a board that did not answer is not taken for gone because another spelling of its name is", async () => {
  clean();
  const m = watch("A", ["acme-corp.com"]); (m.search as { useAts: boolean }).useAts = true;
  boards = { "acme-corp": 200 };
  await run(m, false);
  const live = count("open", "boards.example");
  assert.ok(live > 0);
  boards = { "acme-corp": 503 };          // acmecorp answers 404
  for (let d = 0; d < 20; d++) { age(1); db.exec("UPDATE ats_boards SET checked_at = datetime(checked_at, '-1 day')"); await run(m); dbSweepClosed(); }
  assert.equal(count("open", "boards.example"), live);
});

test("postings stored before lists had their own keys can still close, and live ones do not", async () => {
  const { dbMigrate } = await import("./db.ts");
  clean();
  orgs = { "alpha.com": { live: range(3) } }; search = { live: range(3) };
  const w = watch("w1", ["alpha.com"]), q = query("q1");
  await run(w, false); await run(q, false);
  db.exec("UPDATE raw_jobs SET origin_key = substr(origin_key, 1, instr(origin_key, '|') - 1); DELETE FROM source_fetches; DELETE FROM meta WHERE k = 'lists:v1'");
  db.exec("INSERT INTO source_fetches (key, last_ok_at) VALUES ('hcorg@w1', datetime('now')), ('hiringcafe@q1', datetime('now'))");
  await dbMigrate();
  orgs["alpha.com"]!.live = [1]; search.live = [1];
  await daily(w, 16); await daily(q, 16);
  for (const like of ["alpha.com", "search.example"]) { assert.equal(count("closed", like), 2, like); assert.equal(count("open", like), 1, like); }
});
