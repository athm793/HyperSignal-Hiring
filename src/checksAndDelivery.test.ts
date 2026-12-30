// One-off checks that go wrong, and webhooks that fail: what happened has to be visible, and nothing
// waiting may be lost, sent twice or marked as sent.
process.env.HC_TRANSPORT = "http";
process.env.HC_COOLDOWN_MS = "0";
process.env.ATS_PAUSE_MS = "1";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ClientConfig } from "./types.ts";

const D = await import("./db.ts");
const { db } = D;
const { startServer, markReady } = await import("./server.ts");
const { deliver, flushPendingDeliveries, toSignal } = await import("./delivery.ts");
const { runAccountCheck } = await import("./accountCheck.ts");
const { deliveryWarnings, stopSchedules } = await import("./scheduler.ts");

const realFetch = globalThis.fetch;
const page = (props: unknown) => new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props } })}</script>`);
let slow = 0;
globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
  const url = new URL(String(u));
  if (url.hostname === "127.0.0.1") return realFetch(url, init);
  if (slow) await new Promise((r) => setTimeout(r, slow));
  if (url.hostname !== "hiring.cafe") return new Response("{}", { status: url.hostname.endsWith("lever.co") && url.href.includes("partly") ? 503 : 404 });
  if (url.pathname.includes("broken")) return new Response("x", { status: 502 });
  if (url.pathname.startsWith("/org/")) { const d = url.pathname.slice(5); return page({ totalJobs: 1, initialJobs: [{ id: d, apply_url: `https://${d}/1`, job_information: { title: "Engineer", description: "" }, v5_processed_job_data: { company_name: d, core_job_title: "Engineer" } }] }); }
  return new Response('<div class="job">We run zeppelinops here</div>');
}) as typeof fetch;

const got: Array<{ path: string; body: any }> = []; let answer: (path: string) => number = () => 200; let wait = 0;
const sink = http.createServer((q, r) => { let b = ""; q.on("data", (c) => { b += c; }); q.on("end", () => setTimeout(() => { const s = answer(q.url!); if (s === 200) got.push({ path: q.url!, body: JSON.parse(b) }); r.statusCode = s; r.end(); }, wait)); });
await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
const hook = (p = "") => `http://127.0.0.1:${(sink.address() as AddressInfo).port}/${p}`;
const srv = startServer(0); if (!srv.listening) await new Promise<void>((r) => srv.once("listening", () => r()));
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`; markReady();
after(async () => { await new Promise((r) => setTimeout(r, 300)); stopSchedules(); globalThis.fetch = realFetch; sink.close(); sink.closeAllConnections(); srv.close(); srv.closeAllConnections(); });

const api = async (method: string, path: string, body?: unknown) => { const r = await realFetch(base + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const until = async (id: string, status: RegExp) => { for (let i = 0; i < 200; i++) { const s = await api("GET", "/api/account/searches/" + id); if (status.test(s.status)) return s; await new Promise((r) => setTimeout(r, 25)); } throw new Error("never finished"); };
const monitor = (over: object = {}) => ({ name: "m", active: true, search: { keywords: [] }, delivery: { webhook_url: hook() }, ...over }) as unknown as ClientConfig;
const queue = (n: number) => { for (const t of ["matches", "job_origins", "job_technologies", "raw_jobs"]) db.exec(`DELETE FROM ${t}`); got.length = 0;
  for (let i = 0; i < n; i++) { D.upsertJob({ id: `q${i}`, source: "ats:x", externalId: `q${i}`, title: "T", company: null, location: null, state: null, remote: false, url: `https://e.example/${i}`, postedAt: null, raw: null }); db.prepare("INSERT INTO matches (job_id, client) VALUES (?, 'm')").run(`q${i}`); } };

test("a check names the companies it could not look up, exports what is shown, and can be run again", async () => {
  const { id } = await api("POST", "/api/account/searches", { name: "c", domains: ["fine.com", "good.com", "broken.com", "foo"], search: { keywords: [] } });
  const s = await until(id, /done/);
  assert.match(s.error, /2 of 4 companies could not be checked/);
  assert.deepEqual(s.unchecked.map((u: { input: string }) => u.input).sort(), ["broken.com", "foo"]);
  assert.match((await api("GET", "/api/account/searches")).items[0].error, /could not be checked/);
  assert.ok("comp_min" in s.hits[0] && "country" in s.hits[0], "the advanced filter has something to look at");
  const csv = await api("POST", `/api/account/searches/${id}/export`, { rows: [[s.hits[0].input_company, s.hits[0].url]] });
  assert.equal(csv.split("\n").length, 2);
  const again = await api("POST", `/api/account/searches/${id}/resume`, { fresh: true });
  assert.notEqual(again.id, id); assert.equal((await until(again.id, /done/)).totalHits, 2);
  db.prepare("UPDATE account_searches SET status = 'stopped' WHERE id = ?").run(id);
  assert.equal((await api("POST", `/api/account/searches/${id}/resume`, {})).id, id);
  assert.equal((await until(id, /done/)).totalHits, 2);
});

test("a company read only in part still has its descriptions searched", async () => {
  const jobs = Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, apply_url: `https://partly.com/${i}`, job_information: { title: "Engineer" }, v5_processed_job_data: { company_name: "Partly" } }));
  assert.ok(jobs);
  const [r] = await runAccountCheck(["partly.com"], { keywords: [] } as never, { scrapeDescriptions: true } as never);
  assert.ok(r!.errors?.length, "lever did not answer"); assert.equal(r!.matched, 1);
});

test("deleting a running check leaves nothing of it behind", async () => {
  slow = 60;
  const { id } = await api("POST", "/api/account/searches", { name: "d", domains: ["one.com", "two.com", "three.com"], search: { keywords: [] } });
  await new Promise((r) => setTimeout(r, 30));
  await api("DELETE", "/api/account/searches/" + id); slow = 0;
  await new Promise((r) => setTimeout(r, 900));
  assert.equal((db.prepare("SELECT COUNT(*) c FROM account_search_hits WHERE search_id = ?").get(id) as { c: number }).c, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM job_origins WHERE origin = ?").get("ac:" + id) as { c: number }).c, 0);
});

test("two deliveries at once send each match once", async () => {
  queue(6); wait = 40;
  await Promise.all([deliver(monitor()), deliver(monitor()), flushPendingDeliveries([monitor()])]); wait = 0;
  assert.equal(got.flatMap((g) => g.body.signals).length, 6);
});

test("a webhook whose ${NAME} is missing keeps everything waiting and says so", async () => {
  queue(3); const m = monitor({ delivery: { webhook_url: hook("${NO_SUCH_NAME}") } });
  assert.equal(await deliver(m), 0);
  assert.equal(got.length, 0, "half an address is never called"); assert.equal(D.countUndelivered("m"), 3);
  assert.match(D.dbDeliveryHealth().find((h) => !h.ok)!.note, /NO_SUCH_NAME.* is not set/); assert.match(deliveryWarnings(m)[0]!, /NO_SUCH_NAME/);
  await deliver(monitor()); assert.equal(D.countUndelivered("m"), 0);
});

test("health is kept per webhook, and forgotten with the webhook or the monitor", async () => {
  queue(1); answer = (p) => (p === "/bad" ? 500 : 200);
  await deliver(monitor({ delivery: { webhook_url: hook("bad") } }));
  assert.equal(D.dbDeliveryHealth().filter((h) => !h.ok).length, 1);
  await deliver(monitor({ delivery: { webhook_url: "" } }));
  assert.equal(D.dbDeliveryHealth().length, 0);
  queue(1); await deliver(monitor({ delivery: { webhook_url: hook("bad") } }));
  const ok = { delivery: { webhook_url: hook("fine") }, signal_webhooks: { funding: hook("bad") } };
  const { deliverSignals } = await import("./delivery.ts");
  for (const [k, type] of [["h1", "funding-form-d"], ["h2", "sending-tool-added"]] as const) D.dbInsertSignal({ dedupKey: k, domain: "a.com", type, title: k, client: "m" });
  await deliverSignals(monitor(ok)); assert.equal(D.dbDeliveryHealth().filter((h) => !h.ok && h.kind === "signals").length, 1, "a working route on the same host does not hide it");
  assert.match(D.dbDeliveryHealth()[0]!.target, /^m \((matches|signals) to 127\.0\.0\.1\)$/);
  D.dbDeleteClient("m"); assert.equal(D.dbDeliveryHealth().length, 0);
  answer = () => 200;
});

test("signals of a one-off check go out later when the webhook was down", async () => {
  D.dbCreateSignalCheck("chk1", "c", { domains: ["a.com"], signals: ["dns"], webhook: hook("chk") }, 1);
  D.dbInsertSignal({ dedupKey: "chk1:x", domain: "a.com", type: "funding-form-d", title: "t", checkId: "chk1" });
  D.dbFinishSignalCheck("chk1", "stopped"); got.length = 0; answer = () => 500;
  await flushPendingDeliveries([]); assert.equal(got.length, 0);
  answer = () => 200;
  await flushPendingDeliveries([]); await flushPendingDeliveries([]);
  assert.equal(got.length, 1);
});

test("a digest that failed is tried again within the hour, one that is not due is left alone", async () => {
  queue(2); const m = monitor({ delivery: { webhook_url: hook("dig"), mode: "scheduled", schedule: "0 9 * * 1" } });
  await flushPendingDeliveries([m]); assert.equal(got.length, 0);
  answer = () => 500; await deliver(m); answer = () => 200;
  db.exec("UPDATE matches SET created_at = datetime('now', '+1 hour') WHERE job_id = 'q1'");   // came in after the digest
  D.dbInsertSignal({ dedupKey: "later", domain: "a.com", type: "funding-form-d", title: "t", client: "m" });
  await flushPendingDeliveries([m]);
  assert.deepEqual(got.map((g) => [g.body.event, g.body.signals.length]), [["matches.new", 1]], "only what the failed digest left");
  assert.equal(D.countUndelivered("m"), 1);
});

test("a digest whose matches fail and signals succeed is still tried again", async () => {
  queue(1); const m = monitor({ delivery: { webhook_url: hook("both"), mode: "scheduled", schedule: "0 9 * * 1" } });
  const { deliverSignals } = await import("./delivery.ts");
  answer = () => 500; await deliver(m); answer = () => 200; await deliverSignals(m);
  D.dbRecordDelivery({ owner: "m to London", kind: "matches", host: "h", id: "x" }, false, "HTTP 500");
  await flushPendingDeliveries([m]); assert.equal(D.countUndelivered("m"), 0);
  assert.deepEqual(D.dbDeliveryHealth().filter((h) => !h.ok).map((h) => h.owner), ["m to London"], "another monitor's record is its own");
  D.dbKeepDelivery("m to London");
});

test("a whole-list action does only what the question said", async () => {
  queue(3); const all = await api("GET", "/api/admin/jobs/bulk-count"); assert.equal(all.expect, 3);
  D.upsertJob({ id: "late", source: "ats:x", externalId: "late", title: "T", company: null, location: null, state: null, remote: false, url: "https://e.example/late", postedAt: null, raw: null });
  assert.match((await api("POST", "/api/admin/jobs/bulk-delete", { filter: {}, ...all, expect: 1 })).error, /3 jobs match now, not 1. Nothing was changed/);
  assert.equal((await api("POST", "/api/admin/jobs/bulk-delete", { filter: {}, ...all })).removed, 3);
  assert.deepEqual(db.prepare("SELECT id FROM raw_jobs").all().map((r) => r.id), ["late"], "what came in meanwhile stays");
  assert.match((await api("POST", "/api/admin/jobs/bulk-delete", { filter: {} })).error, /every record/);
});

test("a deleted signal check sends nothing and leaves nothing", async () => {
  got.length = 0;
  const { id } = await api("POST", "/api/signal-checks", { name: "s", domains: ["one.com", "two.com"], signals: ["ats"], webhook: hook("gone") });
  await api("DELETE", "/api/signal-checks/" + id);
  await new Promise((r) => setTimeout(r, 1200));
  for (const t of ["signals", "signal_check_results"]) assert.equal((db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE check_id = ?`).get(id) as { c: number }).c, 0, t);
  assert.equal(got.length, 0);
});

test("a monitor whose ${NAME} is missing can still be switched off", async () => {
  const { saveClient } = await import("./config.ts");
  const c = { name: "e", active: true, search: { keywords: ["x"] }, delivery: { webhook_url: "${NOPE_X}" } }; saveClient(c);
  assert.equal((await api("PUT", "/api/clients/e", { ...c, active: false })).ok, true);
  assert.equal((await api("PUT", "/api/clients/e", { ...c, search: { keywords: ["y"] } })).ok, true);
  assert.match((await api("PUT", "/api/clients/e", { ...c, delivery: { webhook_url: "${NOPE_Y}" } })).error, /NOPE_Y/);
});

test("an emptied or negative batch size keeps the current one, and 0 is still 'no limit'", async () => {
  await api("PUT", "/api/settings", { webhookBatchSize: 7 });
  for (const v of ["", null, -5, "x"]) assert.equal((await api("PUT", "/api/settings", { webhookBatchSize: v })).webhookBatchSize ?? D.dbGetSettings().webhookBatchSize, 7, String(v));
  await api("PUT", "/api/settings", { webhookBatchSize: 0 }); assert.equal(D.dbGetSettings().webhookBatchSize, 0);
});

test("with old jobs hidden, the totals count what the list shows", async () => {
  queue(3); db.exec("UPDATE raw_jobs SET posted_at = datetime('now', '-90 days') WHERE id = 'q0'; UPDATE raw_jobs SET company = 'Acme'");
  D.dbSaveSettings({ ...D.dbGetSettings(), retentionMode: "hide", retentionDays: 30 });
  const s = await api("GET", "/api/stats"); const list = await api("GET", "/api/matches");
  assert.deepEqual([s.totalFound, s.statusCounts.open, list.total, (await api("GET", "/api/companies")).items[0].roles], [2, 2, 2, 2]);
  D.dbSaveSettings({ ...D.dbGetSettings(), retentionMode: "off" });
});

test("the Test button sends the same fields as a real delivery", async () => {
  got.length = 0; await api("POST", "/api/test-webhook", { url: hook("t") });
  assert.deepEqual(Object.keys(got[0]!.body.signals[0]).sort(), Object.keys(toSignal({})).sort());
});

test("technology search counts every match and pages through them", async () => {
  const ins = db.prepare("INSERT INTO technologies (id, name, canonical) VALUES (?, ?, ?)");
  for (let i = 0; i < 60; i++) ins.run(910000 + i, `Zzdata ${i}`, `zzdata ${i}`);
  const a = await api("GET", "/api/technologies?q=zzdata&limit=40"), b = await api("GET", "/api/technologies?q=zzdata&limit=40&offset=40");
  assert.deepEqual([a.total, a.items.length, b.items.length], [60, 40, 20]);
});

test("opening the database, as a second copy does, leaves running work alone", async () => {
  D.dbCreateAccountSearch("live", "x", {}, 1);
  assert.equal(D.dbGetAccountSearch("live")!.status, "running");
  db.exec(`INSERT INTO meta (k, v) VALUES ('deliver:gone', '{"target":"gone","ok":false,"note":"HTTP 500","at":"2026-01-01","failures":1}')`);
  D.dbRecordDelivery({ owner: "m", kind: "matches", host: "h", id: "x" }, false, "HTTP 500");
  D.reconcileOrphanedRuns();
  const left = D.dbDeliveryHealth().map((h) => h.owner ?? h.target);
  assert.ok(left.includes("m") && !left.includes("gone"), "records of an older version are dropped"); D.dbKeepDelivery("m");
  assert.equal(D.dbGetAccountSearch("live")!.status, "paused", "after a crash it can carry on");
});
