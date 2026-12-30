// A change is a difference from something we really read. Each case here once reported a company's
// history as news, said "no" about something nobody had read, or told only one of two monitors.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import type { ClientConfig } from "../types.ts";

// DNS answers, by record. An Error is a lookup that failed.
type Mx = Array<{ priority: number; exchange: string }>;
let mx: Mx | Error = [], txt: string[] | Error = [];
const none = () => Object.assign(new Error("no records"), { code: "ENODATA" });
const real = { ...dns };
Object.assign(dns, {
  resolveMx: async () => { if (mx instanceof Error) throw mx; return mx; },
  resolveTxt: async (name: string) => { if (name.startsWith("_dmarc")) throw none(); if (txt instanceof Error) throw txt; return txt.map((t) => [t]); },
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
});
syncBuiltinESMExports();
after(() => { Object.assign(dns, real); syncBuiltinESMExports(); });

const D = await import("../db.ts");
const { runClientSignals, producerByKey } = await import("./index.ts");
const { setSignalMonitors, recordSignals } = await import("./record.ts");
const { deliverSignals, scanAndDeliver } = await import("../delivery.ts");
const { db } = D;

let answer: (u: URL) => Response = () => new Response("", { status: 404 });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
  const url = new URL(String(u));
  return url.hostname === "127.0.0.1" ? realFetch(url, init) : answer(url);
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const DOM = "corvidale.com", CO = "Corvidale Robotics";
const check = (key: string, over = {}) => producerByKey(key)!.check(DOM, { company: CO, ...over });
const state = (key: string) => D.dbGetDomainState(DOM, key);
const fired = (r: { signals: Array<{ type: string }> }) => r.signals.map((s) => s.type);
const monitor = (name: string, signals: string[], hook = "") => ({ name, active: true, kind: "watchlist", signals,
  search: { orgDomains: [DOM] }, delivery: { mode: "realtime", webhook_url: hook } }) as unknown as ClientConfig;
beforeEach(() => { for (const t of ["domain_state", "domain_flags", "signals", "ats_boards", "raw_jobs"]) db.exec(`DELETE FROM ${t}`); setSignalMonitors(null); mx = []; txt = []; });

test("DNS: a record that could not be read first time is not 'new' when it is", async () => {
  mx = [{ priority: 1, exchange: "aspmx.l.google.com" }]; txt = new Error("timeout");
  const first = await check("dns");
  assert.equal(first.flag, undefined, "and no claim that they use no tools");
  txt = ["v=spf1 include:_spf.klaviyo.com include:hubspotemail.net ~all"];
  assert.deepEqual(fired(await check("dns")), []);
  txt = ["v=spf1 include:_spf.klaviyo.com include:hubspotemail.net include:sendgrid.net ~all"];
  assert.deepEqual(fired(await check("dns")), ["dns-tool-added"]);
  txt = new Error("timeout");
  assert.deepEqual(fired(await check("dns")), []);
  txt = ["v=spf1 include:_spf.klaviyo.com include:hubspotemail.net include:sendgrid.net ~all"];
  assert.deepEqual(fired(await check("dns")), []);
});

test("DNS: two mail servers sharing first place may come in any order", async () => {
  const a = { priority: 10, exchange: "mx.pphosted.com" }, b = { priority: 10, exchange: "aspmx.l.google.com" };
  mx = [a, b]; await check("dns");
  mx = [b, a]; assert.deepEqual(fired(await check("dns")), []);
  mx = [a, b]; assert.deepEqual(fired(await check("dns")), []);
  mx = [{ priority: 10, exchange: "x.mail.protection.outlook.com" }];
  assert.deepEqual(fired(await check("dns")), ["dns-mx-changed"]);
});

const rss = (...titles: string[]) => new Response(titles.map((t) => `<item><title>${t}</title><link>https://n.example/${encodeURIComponent(t)}</link><pubDate>${new Date(Date.now() - 864e5).toUTCString()}</pubDate></item>`).join(""));
test("news: an edition that failed first time brings history, not news, when it recovers", async () => {
  const old = `${CO} raises $20M Series B`;
  answer = (u) => u.searchParams.get("gl") === "US" ? new Response("", { status: 503 }) : rss();
  assert.equal((await check("news")).flag, undefined);
  answer = (u) => u.searchParams.get("gl") === "US" ? rss(old) : rss();
  assert.deepEqual(fired(await check("news")), []);
  answer = (u) => u.searchParams.get("gl") === "US" ? rss(old, `${CO} acquires Smallco`, `${CO} lays off 40 staff`) : rss();
  assert.ok((await check("news")).signals.length >= 1);
  assert.ok((await check("news")).signals.length === 0, "and once only");
});

test("subdomains: the two logs are not compared with each other, and a full list still hears of new names", async () => {
  const stale = () => db.exec("UPDATE domain_state SET value = '2020-01-01T00:00:00Z' WHERE key = '_checked'");
  let crt: string[] | null = null, spot = ["app", "docs"];
  answer = (u) => u.hostname === "crt.sh" ? (crt ? new Response(JSON.stringify(crt.map((n) => ({ name_value: `${n}.${DOM}` })))) : new Response("", { status: 502 }))
    : new Response(JSON.stringify(spot.map((n) => ({ dns_names: [`${n}.${DOM}`] }))));
  await check("subdomains"); stale();
  crt = ["app", "docs", "old1", "old2", "old3"];
  assert.deepEqual(fired(await check("subdomains")), []); stale();
  crt.push("shop");
  assert.deepEqual((await check("subdomains")).signals.map((s) => s.title), [`New subdomain: shop.${DOM}`]); stale();
  crt = null; spot = ["app", "docs", "shop"];
  assert.deepEqual(fired(await check("subdomains")), []); stale();
  crt = Array.from({ length: 500 }, (_, i) => `host-number-${i}`);
  db.exec("DELETE FROM domain_state"); await check("subdomains"); stale();
  crt.push("pay", "id");
  assert.equal((await check("subdomains")).signals.length, 2); stale();
  assert.equal((await check("subdomains")).signals.length, 0);
});

const board = () => new Response(JSON.stringify({ jobs: [{ id: 1, title: "Clerk", absolute_url: `https://b.example/1`, company_name: "Corvidale" }] }));
test("job board: one that did not answer is not 'none', and finding it later is not a switch", async () => {
  answer = (u) => new Response("{}", { status: u.hostname.includes("greenhouse") ? 503 : 404 });
  const first = await check("ats");
  assert.equal(first.flag, undefined); assert.match(first.facts["ATS"]!, /greenhouse did not answer/);
  answer = (u) => u.hostname.includes("greenhouse") ? board() : new Response("{}", { status: 404 });
  assert.deepEqual(fired(await check("ats")), []);
  assert.ok(state("ats").has("greenhouse"));
});

const filer = (cik: string, name: string, filings: Array<[string, string]>) => (u: URL) => {
  if (u.hostname === "efts.sec.gov") return new Response(JSON.stringify({ hits: { hits: filings.length ? [{ _source: { display_names: [`${name}  (CIK ${cik.padStart(10, "0")})`] } }] : [] } }));
  return new Response(JSON.stringify({ name, filings: { recent: { form: filings.map((f) => f[0]), filingDate: filings.map((f) => f[1]), accessionNumber: filings.map((_, i) => `000${cik}-26-${i}`) } } }));
};
const today = new Date().toISOString().slice(0, 10), past = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
test("SEC: a company's first filing ever is a signal, an older one found with it is not", async () => {
  answer = filer("111", CO, []);
  await check("edgar"); await check("edgar");
  answer = filer("111", CO, [["D", today], ["8-K", past]]);
  assert.deepEqual(fired(await check("edgar")), ["funding-form-d"]);
  assert.deepEqual(fired(await check("edgar")), []);
});
test("SEC: a different filer starts a new comparison instead of replaying its year", async () => {
  D.dbReplaceDomainState(DOM, "edgar", { _v: "1", cik: "222" });
  answer = (u) => u.pathname.includes("0000000222") ? new Response(JSON.stringify({ name: "Somebody Else", filings: {} })) : filer("333", CO, [["D", past], ["8-K", past]])(u);
  assert.deepEqual(fired(await check("edgar")), []);
  assert.equal(state("edgar").get("cik"), "0000000333");
});

test("apps: one App Store not answering does not mean there is no app", async () => {
  db.prepare("INSERT INTO raw_jobs (id, source, external_id, title, company, domain, country, url) VALUES ('j','x','j','t',?,?,'GB','https://x.example')").run(CO, DOM);
  const app = { trackId: 1, trackName: "Corvidale", sellerName: CO, currentVersionReleaseDate: new Date().toISOString() };
  let gb = 200;
  answer = (u) => u.hostname === "itunes.apple.com" ? (u.searchParams.get("country") === "GB" ? new Response(JSON.stringify({ results: [app] }), { status: gb }) : new Response('{"results":[]}')) : new Response("", { status: 500 });
  assert.equal((await check("apps")).flag?.hit, true);
  gb = 503;
  assert.equal((await check("apps")).flag, undefined);
  gb = 200;
  assert.deepEqual(fired(await check("apps")), []);
});

test("website: tools count as removed only after a day, so a maintenance page changes nothing", async () => {
  const on = { "tech:Segment": "Analytics", "tech:HubSpot": "CRM" };
  D.dbReplaceDomainState(DOM, "tech", on);
  answer = () => new Response("<h1>We will be back soon</h1>", { headers: { server: "cloudflare", "cf-ray": "1" } });
  assert.deepEqual(fired(await check("tech")).filter((t) => t === "tech-removed"), []);
  if (state("tech").has("miss:Segment")) {   // the fingerprint list is not part of the repository
    assert.ok(state("tech").has("tech:Segment"));
    db.exec("UPDATE domain_state SET value = '2020-01-01T00:00:00Z' WHERE key LIKE 'miss:%'");
    assert.equal(fired(await check("tech")).filter((t) => t === "tech-removed").length, 2);
  }
});

test("Product Hunt: only the company's own launch counts", async () => {
  const entry = (id: string, title: string, text = "") => `<entry><id>${id}</id><title>${title}</title><link href="https://ph.example/${id}"/><published>${today}</published><content>${text}</content></entry>`;
  answer = () => new Response(entry("1", "Rowdeck", "works with supacorvidale.com and my-corvidale.com") + entry("2", `Weekly digests for ${CO}`) + entry("3", `${CO} Studio`) + entry("4", "Atlas", "see https://corvidale.com/atlas"));
  assert.deepEqual((await check("ph")).signals.map((s) => s.detail && (s.detail as { entry: string }).entry), [`${CO} Studio`, "Atlas"]);
});

test("every monitor watching the company hears of a change, once each", async () => {
  const a = monitor("teamA", ["dns"]), b = monitor("teamB", ["dns"]), off = monitor("teamC", ["news"]);
  setSignalMonitors(() => [a, b, off]);
  mx = [{ priority: 1, exchange: "aspmx.l.google.com" }]; txt = ["v=spf1 -all"];
  await runClientSignals(a); await runClientSignals(b);
  txt = ["v=spf1 include:_spf.klaviyo.com ~all"];
  assert.equal(await runClientSignals(a), 1); await runClientSignals(b); await runClientSignals(a);
  assert.deepEqual((db.prepare("SELECT client FROM signals ORDER BY client").all() as { client: string }[]).map((r) => r.client), ["teamA", "teamB"]);
  D.dbUpsertClientConfig("teamB", "{}"); D.dbRenameClient("teamB", "teamZ", "{}");
  assert.equal((db.prepare("SELECT dedup_key k FROM signals WHERE client = 'teamZ'").get() as { k: string }).k.endsWith("|teamZ"), true);
  const again = { dedupKey: "warn:new", otherKeys: ["warn:old"], type: "warn-layoff", title: "t", detail: {} };
  D.dbInsertSignal({ dedupKey: "warn:old", domain: DOM, type: "warn-layoff", title: "t", client: "teamA" });
  assert.equal(recordSignals("teamA", DOM, "warn", [again]).fresh, 0, "known under its old key");
});

test("a signal whose webhook failed goes out with the next scan, and two deliveries never send it twice", async () => {
  let status = 500; const got: number[] = [];
  const sink = http.createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => setTimeout(() => { if (status === 200) got.push(...JSON.stringify(b).match(/signal_id/g)!.map(() => 1)); res.statusCode = status; res.end(); }, 40)); });
  await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
  try {
    const m = monitor("hooked", ["dns"], `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`);
    D.dbInsertSignal({ dedupKey: "x1", domain: DOM, type: "funding-form-d", title: "t", client: "hooked" });
    mx = [{ priority: 1, exchange: "aspmx.l.google.com" }]; txt = ["v=spf1 -all"];
    await scanAndDeliver(m); assert.equal(got.length, 0);
    status = 200;
    await Promise.all([scanAndDeliver(m), deliverSignals(m), deliverSignals(m)]);
    assert.equal(got.length, 1);
  } finally { sink.close(); sink.closeAllConnections(); }
});

test("feed: dismissing a group takes all of it, companies are counted once, and the shown name can be searched", () => {
  for (const [i, company] of [[1, "Acorn Ridge"], [2, null], [3, "Acorn"]] as const)
    D.dbInsertSignal({ dedupKey: `g${i}`, domain: DOM, company, type: "funding-form-d", title: `raise ${i}`, client: "m", observedAt: today });
  db.prepare("INSERT INTO company_domains (company_key, company, domain, source) VALUES ('acorn ridge', 'Acorn Ridge', ?, 'manual')").run(DOM);
  assert.equal(D.dbSignalStats({ grouped: false }).companies, 1);
  assert.equal(D.dbListSignals({ q: "Acorn Ridge" }).total, 2);
  const [row] = D.dbListSignals({ collapse: true }).items as Array<{ id: number; sources: Array<{ id: number }> }>;
  D.dbDismissSignals([row!.id, ...row!.sources.map((s) => s.id)]);
  assert.equal(D.dbListSignals({ collapse: true }).total, 0);
  assert.equal(D.dbDeliveryBacklog().total, 0, "what was dismissed is not waiting to be sent");
});

test("job board: a vendor once read as unused is still known to be, after a bad day", async () => {
  const jobs = (up: string[], down: string[] = []) => (u: URL) =>
    up.some((v) => u.hostname.includes(v)) ? (u.hostname.includes("lever") ? new Response(JSON.stringify([{ id: "1", text: "Clerk", hostedUrl: "https://b.example/1", categories: {} }])) : board())
      : new Response("{}", { status: down.some((v) => u.hostname.includes(v)) ? 503 : 404 });
  const scan = async (a: typeof answer) => { db.exec("DELETE FROM ats_boards"); answer = a; return fired(await check("ats")); };
  assert.deepEqual(await scan(jobs(["lever"])), []); assert.ok(state("ats").has("lever"));
  assert.deepEqual(await scan(jobs(["lever"], ["greenhouse"])), []);
  assert.deepEqual(await scan(jobs(["lever", "greenhouse"])), ["ats-switched"]);
  assert.deepEqual(await scan(jobs(["lever"], ["greenhouse"])), [], "not answering is not leaving");
  assert.ok(state("ats").has("greenhouse"));
});

test("subdomains: a list saved by an older version still tells what is new", async () => {
  for (const names of [["app", "docs", "shop"], ["app", ...Array.from({ length: 20 }, (_, i) => `h${i}`)]]) {
    D.dbReplaceDomainState(DOM, "subdomains", { _checked: "2020-01-01T00:00:00Z", [`sub:app.${DOM}`]: "1", [`sub:docs.${DOM}`]: "1" });
    answer = () => new Response(JSON.stringify(names.map((n) => ({ name_value: `${n}.${DOM}` }))));
    assert.equal((await check("subdomains")).signals.length, names.length === 3 ? 1 : 0);
  }
});

test("WARN: a New York notice is told once, however the two lists name it", async () => {
  const [y, m, d] = today.split("-"), us = `${Number(m)}/${Number(d)}/${y}`;
  let state: string[] = [], national: string[] | null = null, clock = 0;
  answer = (u) => u.hostname === "dol.ny.gov" ? new Response(state.map((c) => `<tr><td>${CO}</td><td>${c}</td><td>${us}</td></tr>`).join("") + "<tr><td>Zed Ltd</td><td>X</td><td>" + us + "</td></tr>")
    : new Response(national ? ["hash_id,notice_date,effective_date,postal_code,company,location,jobs,is_closure,is_temporary,is_superseded", ...national.map((c, i) => `h${i},${today},,NY,${CO},${c},120,false,false,false`)].join("\n") : "", { status: national ? 200 : 500 });
  const now = Date.now; Date.now = () => now() + clock;
  const scan = async (s: string[], n: string[] | null) => { state = s; national = n; clock += 7 * 3600e3 * 4; return recordSignals("m", DOM, "warn", (await check("warn")).signals).fresh; };
  const fresh = () => db.exec("DELETE FROM signals");
  const count = () => (db.prepare("SELECT COUNT(*) c FROM signals").get() as { c: number }).c;
  try {
    assert.equal(await scan(["Albany"], null), 1);
    assert.equal(await scan(["Buffalo", "Albany"], null), 1, "the second one, and not the first again");
    assert.equal(await scan(["Buffalo", "Albany"], ["Albany", "Buffalo"]), 0);
    fresh(); assert.equal(await scan(["Troy", "Kingston"], null), 2);
    assert.equal(await scan(["Troy", "Kingston"], ["Rensselaer County", "Ulster County"]), 0, "other names for the same two");
    fresh(); await scan(["Albany"], null);
    assert.equal(await scan(["Albany", "Buffalo"], ["Albany County"]), 1, "the new one, though the national list has only the old one");
    assert.match((db.prepare("SELECT title FROM signals ORDER BY id DESC LIMIT 1").get() as { title: string }).title, /Buffalo/);
    fresh(); await scan(["A", "B", "C", "D"], null); assert.equal(await scan([], ["E", "F", "G", "H"]), 0, "four, under other names");
    assert.equal(count(), 4);
    const many = Array.from({ length: 40 }, (_, i) => `Site ${i}`);
    fresh(); assert.deepEqual([await scan(many, null), await scan([...many, "One more"], null)], [40, 1]);
    fresh(); const each: number[] = [];
    for (const n of [1, 2, 3, 4, 5, 5]) each.push(await scan(["E", "D", "C", "B", "A"].slice(5 - n), null));
    assert.deepEqual(each, [1, 1, 1, 1, 1, 0], "one more each time");
    for (const n of [["A", "B", "C"], null]) { fresh(); await scan(["A", "B", "C"], n); assert.equal(await scan(["D", "A", "B", "C"], n), 1); assert.equal(await scan(["D", "A", "B", "C"], ["A", "B", "C", "D"]), 0); }
    fresh(); await scan(["Albany"], ["Albany County"]);
    assert.match((db.prepare("SELECT title FROM signals").get() as { title: string }).title, /120 jobs.*Albany,/, "the national list's number is kept");
    fresh(); assert.equal(await scan([], ["Albany", "Albany"]), 2, "two sites in one city");
    fresh(); D.dbInsertSignal({ dedupKey: `warn-layoff:${DOM}:h0`, domain: DOM, type: "warn-layoff", title: "t", client: "m" });
    assert.equal(await scan([], ["Albany"]), 0, "stored by an older version under the national id");
    fresh(); D.dbInsertSignal({ dedupKey: `warn-layoff:${DOM}:ny:corvidale robotics:${today}`, domain: DOM, type: "warn-layoff", title: "t", client: "m" });
    assert.equal(await scan(["Albany"], ["Albany County"]), 0, "or under the state's");
  } finally { Date.now = now; }
});

test("feed: with no monitor chosen, one change is one row and one dismissal, and undo brings back what went", () => {
  setSignalMonitors(() => [monitor("a", ["dns"]), monitor("b", ["dns"])]);
  recordSignals("a", DOM, "dns", [{ dedupKey: "k1", type: "sending-tool-added", title: "t", detail: {} }]);
  for (const collapse of [true, false]) assert.equal(D.dbListSignals({ collapse }).total, 1);
  for (const grouped of [true, false]) assert.equal(D.dbSignalStats({ grouped }).total, 1);
  assert.equal(D.dbListSignals({ collapse: true, client: "b" }).total, 1);
  const id = Number(D.dbListSignals({ collapse: true }).items[0]!.id);
  const gone = D.dbDismissSignals([id], true, true); assert.equal(gone.length, 2);
  assert.equal(D.dbListSignals({ collapse: true }).total, 0);
  D.dbDismissSignals(gone, false); assert.equal(D.dbListSignals({ client: "a" }).total, 1);
  D.dbDismissSignals([id]); D.dbDismissSignals(D.dbDismissSignals([id], true, true), false);
  assert.deepEqual([D.dbListSignals({ client: "a" }).total, D.dbListSignals({ client: "b" }).total], [0, 1], "one dismissed earlier stays so");
});
