// Monitors: saving, renaming and deleting one, and what that does to the matches it has collected.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";

const dir = join(tmpdir(), `monitors-${process.pid}`);
mkdirSync(dir, { recursive: true });
process.env.CLIENTS_DIR = dir;
const { db, upsertJob, dbCompanies, dbStatusCounts, dbAdminJobs } = await import("./db.ts");
const { startServer, markReady } = await import("./server.ts");
const { reload, reloadAsync, getClients, init } = await import("./engine.ts");
const { stopSchedules } = await import("./scheduler.ts");
const { runSource, backfillMatches } = await import("./ingest.ts");
const { fetchStarted, fetchDone, clientKey, isStopRequested } = await import("./fetchBus.ts");
const { loadClients, saveClient } = await import("./config.ts");
const { registry } = await import("./sources/index.ts");

init();
const srv = startServer(0);
if (!srv.listening) await new Promise<void>((r) => srv.once("listening", () => r()));
const port = (srv.address() as AddressInfo).port;
markReady();
after(async () => { await idle(); stopSchedules(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

const call = (method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, "content-type": "application/json" } }, (res) => {
    let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, json: t ? JSON.parse(t) : null }));
  });
  req.on("error", reject); req.end(body ? JSON.stringify(body) : undefined);
});
const idle = () => reloadAsync({ backfill: false });       // queued behind whatever a save started
const job = (id: string, title: string, over: Record<string, unknown> = {}) => upsertJob({
  id, source: "hiringcafe", externalId: id, title, company: "Acme", location: "Paris, France", state: null, remote: false,
  url: `https://acme.com/jobs/${id}`, postedAt: new Date().toISOString(), domain: "acme.com", raw: null, ...over } as never);
const cfg = (name: string, search: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ name, active: true, search: { keywords: ["engineer"], ...search }, ...over });
const matched = (client: string) => (db.prepare("SELECT job_id FROM matches WHERE client = ? AND dismissed = 0 ORDER BY job_id").all(client) as { job_id: string }[]).map((r) => r.job_id);

beforeEach(async () => {
  await idle();
  db.exec("DELETE FROM matches; DELETE FROM job_technologies; DELETE FROM job_origins; DELETE FROM raw_jobs; DELETE FROM clients");
  for (const f of readdirSync(dir)) rmSync(join(dir, f));
  reload();
});

test("a rule about seniority, salary, country, industry or status keeps the matches that satisfy it", async () => {
  job("a", "Engineer", { country: "FR", raw: { seniority: "Senior Level", comp_min: 90000, industry: ["Health Care"] } });
  job("b", "Engineer", { country: "US", raw: { seniority: "Entry Level", comp_min: 20000, industry: ["Retail"] } });
  const rules: Array<[string, string, unknown]> = [
    ["seniority", "anyof", ["Senior Level"]], ["salaryMin", "gte", 50000], ["country", "anyof", ["FR"]], ["industry", "eq", "health care"],
  ];
  for (const [field, op, value] of rules) {
    await call("POST", "/api/clients", cfg("m", {})); await idle();
    assert.deepEqual(matched("m"), ["a", "b"]);
    const rule = { combinator: "AND", children: [{ field, op, value }] };
    await call("PUT", "/api/clients/m", cfg("m", { matchFilter: rule })); await idle();
    assert.deepEqual(matched("m"), ["a"], field);
    assert.deepEqual(dbAdminJobs({ query: rule as never, limit: 10, offset: 0 }).map((r) => r.id), ["a"], `${field} in the Jobs database`);
    await call("DELETE", "/api/clients/m"); await idle();
  }
  await call("POST", "/api/clients", cfg("m", { matchFilter: { combinator: "AND", children: [{ field: "status", op: "anyof", value: ["open"] }] } })); await idle();
  assert.deepEqual(matched("m"), ["a", "b"]);
});

test("a monitor deleted and made again finds its stored jobs again", async () => {
  job("a", "Engineer");
  await call("POST", "/api/clients", cfg("m", {})); await idle();
  await call("DELETE", "/api/clients/m"); await idle();
  assert.deepEqual(matched("m"), []);
  await call("POST", "/api/clients", cfg("m", {})); await idle();
  assert.deepEqual(matched("m"), ["a"]);
});

test("a new monitor cannot take the name of an existing one", async () => {
  await call("POST", "/api/clients", cfg("Acme", { exclude: ["keep me"] }));
  for (const name of ["Acme", "acme", " Acme "]) assert.equal((await call("POST", "/api/clients", cfg(name, {}))).status, 409);
  assert.deepEqual(getClients()[0]?.search?.exclude, ["keep me"]);
  await call("POST", "/api/clients", cfg("Other", {}));
  assert.notEqual((await call("PUT", "/api/clients/Other", cfg("ACME", {}))).status, 200);
  assert.equal((await call("PUT", "/api/clients/Gone", cfg("Gone", {}))).status, 404);
});

test("renaming only the capitals keeps the settings file, and every file with the old name goes", async () => {
  writeFileSync(join(dir, "my-own-file.yaml"), "name: Acme\nsearch:\n  keywords: [engineer]\n");
  reload(); init();
  assert.equal((await call("PUT", "/api/clients/Acme", cfg("acme", {}))).status, 200);
  assert.deepEqual(readdirSync(dir), ["acme.yaml"]);
  await call("DELETE", "/api/clients/acme");
  assert.ok(!existsSync(join(dir, "acme.yaml")));
  init();
  assert.deepEqual(loadClients(), [], "a deleted monitor does not come back at the next start");
});

test("a monitor being fetched cannot be renamed, and deleting it stops the fetch", async () => {
  await call("POST", "/api/clients", cfg("m", {}));
  fetchStarted(clientKey("m"), { client: "m", kind: "search", total: 1 });
  try {
    assert.equal((await call("PUT", "/api/clients/m", cfg("n", {}))).status, 409);
    assert.equal((await call("PUT", "/api/clients/m", cfg("m", { exclude: ["x"] }))).status, 200, "other edits are fine");
    await call("DELETE", "/api/clients/m");
    assert.ok(isStopRequested(clientKey("m")));
  } finally { fetchDone(clientKey("m"), { fetched: 0, fresh: 0, matched: 0 }); }
});

test("a hidden match stays hidden when the filter is narrowed and widened again", async () => {
  job("a", "Engineer");
  await call("POST", "/api/clients", cfg("m", {})); await idle();
  db.exec("UPDATE matches SET dismissed = 1");
  await call("PUT", "/api/clients/m", cfg("m", { exclude: ["engineer"] })); await idle();
  await call("PUT", "/api/clients/m", cfg("m", {})); await idle();
  assert.deepEqual(matched("m"), []);
  assert.equal((db.prepare("SELECT dismissed d FROM matches").get() as { d: number }).d, 1);
});

test("a role found by several monitors counts as one role", () => {
  job("a", "Engineer"); job("b", "Lead Engineer", { status: "closed" });
  for (const n of ["m1", "m2", "m3"]) saveClient(cfg(n, {}));
  backfillMatches(loadClients());
  const [c] = dbCompanies({}) as Array<{ openRoles: number; recentRoles: number; score: number }>;
  assert.equal(c!.openRoles, 1); assert.equal(c!.recentRoles, 2); assert.equal(c!.score, 7);
  assert.deepEqual(dbStatusCounts(), { open: 1, closed: 1 });
});

test("a webhook address can be kept out of the settings as ${NAME}", () => {
  process.env.MY_HOOK = "https://hooks.example/abc";
  const saved = saveClient(cfg("m", {}, { delivery: { webhook_url: "${MY_HOOK}" } }));
  assert.equal(saved.delivery?.webhook_url, "${MY_HOOK}");
  assert.equal(loadClients()[0]!.delivery?.webhook_url, "https://hooks.example/abc");
  assert.throws(() => saveClient(cfg("m", {}, { delivery: { webhook_url: "not a url" } })), /web address/);
});

test("a fetch already running judges what it finds by the settings as they are now", async () => {
  await call("POST", "/api/clients", cfg("m", {}));
  await call("POST", "/api/clients", cfg("gone", {})); await idle();
  const started = getClients();
  const real = registry.hiringcafe!;
  registry.hiringcafe = async () => {
    await call("PUT", "/api/clients/m", cfg("m", { exclude: ["intern"] }));
    await call("DELETE", "/api/clients/gone");
    return ["Engineer", "Engineer Intern"].map((title, i) => ({ id: `f${i}`, source: "hiringcafe", externalId: `f${i}`, title, company: "Acme",
      location: null, state: null, remote: false, url: `https://acme.com/${i}`, postedAt: null, domain: "acme.com", raw: null }));
  };
  try { await runSource("m", { type: "hiringcafe", interval: "" } as never, started); } finally { registry.hiringcafe = real; }
  assert.deepEqual(matched("m"), ["f0"]);
  assert.deepEqual(matched("gone"), []);
});

test("editing a word to leave out during a fetch keeps what hiring.cafe vouched for, and a known posting still answers a search", async () => {
  const lead = (i: number) => ({ id: `s${i}`, source: "hiringcafe", externalId: `s${i}`, title: `Head of Revenue ${i}`, company: "Acme", location: null, state: null, remote: false, url: `https://acme.com/s${i}`, postedAt: null, domain: "acme.com", raw: null });
  const mine = { keywords: ["sales leader"] };
  await call("POST", "/api/clients", cfg("m", mine)); await idle();
  const { materializeSources } = await import("./materialize.ts");
  const source = () => materializeSources(getClients()[0]!).find((x) => x.type === "hiringcafe")!;
  const real = registry.hiringcafe!;
  let during = async () => { await call("PUT", "/api/clients/m", cfg("m", { ...mine, exclude: ["intern"] })); };
  registry.hiringcafe = async () => { await during(); return [lead(1), lead(2)]; };
  try {
    await runSource("m", source(), getClients());
    assert.deepEqual(matched("m"), ["s1", "s2"]);
    db.exec("DELETE FROM matches"); during = async () => {};
    db.exec("UPDATE raw_jobs SET seen_at = datetime('now', '-30 days') WHERE id = 's2'");
    await runSource("m", source(), getClients());
    assert.deepEqual((db.prepare("SELECT job_id, delivered FROM matches ORDER BY job_id").all() as object[]).map((r) => ({ ...r })), [{ job_id: "s1", delivered: 0 }, { job_id: "s2", delivered: 1 }]);
    db.exec("UPDATE matches SET dismissed = 1"); await runSource("m", source(), getClients());
    assert.deepEqual(matched("m"), []);
  } finally { registry.hiringcafe = real; }
});

test("a webhook name that is not in .env is refused on save and on Test, not silently sent nowhere", async () => {
  delete process.env.NO_HOOK;
  const r = await call("POST", "/api/clients", cfg("m", {}, { delivery: { webhook_url: "${NO_HOOK}" } }));
  assert.equal(r.status, 400); assert.match(r.json.error, /\$\{NO_HOOK\} is not set in \.env/);
  assert.match((await call("POST", "/api/test-webhook", { url: "https://h.example/${NO_HOOK}" })).json.error, /not set/);
});
