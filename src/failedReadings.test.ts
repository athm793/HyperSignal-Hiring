// A reading that failed must say so. Each case here once came back as "0 jobs, no problem".
// Run: npm test
process.env.HC_TRANSPORT = "http";
process.env.HC_COOLDOWN_MS = "0";
process.env.ATS_PAUSE_MS = "1";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { runSource } = await import("./ingest.ts");
const { discoverAndCacheAts, atsSourcesForDomains } = await import("./sources/ats.ts");
const { hcFetchHtml } = await import("./sources/hcGate.ts");
const { envNum } = await import("./envNum.ts");
const { readText } = await import("./readText.ts");
const { db } = await import("./db.ts");

let answer: (url: URL) => Response = () => new Response("", { status: 404 });
let asked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: string | URL) => { asked.push(String(u)); return answer(new URL(String(u))); }) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

test("a bot check or an error sent with status 200 is reported, not read as no jobs", async () => {
  answer = (u) => new Response(u.hostname === "remoteok.com" ? '{"error":"slow down"}' : "<title>Just a moment...</title>verify you are human");
  for (const cfg of [{ type: "craigslist", cities: ["miami"], queries: ["x"] }, { type: "remoteboards", boards: ["remoteok"] }, { type: "remoteboards", boards: ["wwr"] }]) {
    const r = await runSource("t", { interval: "", ...cfg } as Parameters<typeof runSource>[1], []);
    assert.equal(r.fetched, 0);
    assert.ok(r.warnings?.length || r.error, JSON.stringify(cfg));
  }
});

test("a vendor that gave no answer is asked again next time, and the run says so", async () => {
  db.exec("DELETE FROM ats_boards");
  answer = (u) => new Response("{}", { status: u.hostname.endsWith("lever.co") ? 503 : 404 });
  let told = "";
  await atsSourcesForDomains(["northwindlogistics.com"], 1, "", undefined, undefined, (n, v) => { told = `${n} ${v}`; });
  assert.equal(told, "1 lever");
  asked = [];
  answer = (u) => u.hostname.endsWith("lever.co") ? new Response(JSON.stringify([{ id: "1", text: "Engineer", hostedUrl: "https://jobs.lever.co/northwindlogistics/1", categories: {} }])) : new Response("{}", { status: 404 });
  assert.deepEqual(await discoverAndCacheAts("northwindlogistics.com"), [{ vendor: "lever", slug: "northwindlogistics" }]);
  assert.ok(asked.every((u) => u.includes("lever.co")), "only the one that never answered");
  asked = [];
  assert.equal((await discoverAndCacheAts("northwindlogistics.com")).length, 1);
  assert.equal(asked.length, 0, "and then the cache holds");
});

test("a vendor refusing everything is left alone after a few tries", async () => {
  db.exec("DELETE FROM ats_boards"); asked = [];
  answer = (u) => new Response("{}", { status: u.hostname.endsWith("ashbyhq.com") ? 429 : 404 });
  await atsSourcesForDomains(Array.from({ length: 200 }, (_, i) => `company-number-${i}x.com`), 1, "");
  const n = asked.filter((u) => u.includes("ashbyhq.com")).length;
  assert.ok(n < 200, `400 requests would go out without the pause, saw ${n}`);
});

test("after five minutes of nothing but refusals the run ends with a reason, and still tries now and then", async (t) => {
  const now = Date.now(); let ahead = 0;
  t.mock.method(Date, "now", () => now + ahead);
  answer = () => new Response("no", { status: 403 });
  for (let min = 0; min <= 6; min++) { ahead = min * 60_000; await assert.rejects(hcFetchHtml("https://hiring.cafe/a"), /blocked/); }
  await assert.rejects(hcFetchHtml("https://hiring.cafe/b"), /blocked/, "one request finds out whether it is over");
  asked = [];
  await assert.rejects(hcFetchHtml("https://hiring.cafe/c"), /refused every request for 5 minutes/);
  assert.equal(asked.length, 0);
  ahead += 30_000; answer = () => new Response("fine");
  const all = await Promise.all(Array.from({ length: 50 }, () => hcFetchHtml("https://hiring.cafe/d")));
  assert.ok(all.every((h) => h === "fine"), "the others wait for the one that is finding out");
});

test("a refusal at the end of one run does not make the next one give up", async (t) => {
  const now = Date.now(); let ahead = 0;
  t.mock.method(Date, "now", () => now + ahead);
  answer = () => new Response("no", { status: 403 });
  await assert.rejects(hcFetchHtml("https://hiring.cafe/a"), /blocked/);
  ahead = 6 * 3600_000;
  await assert.rejects(hcFetchHtml("https://hiring.cafe/a"), /blocked/);
  answer = () => new Response("fine");
  assert.equal((await Promise.all(Array.from({ length: 40 }, () => hcFetchHtml("https://hiring.cafe/b")))).length, 40);
});

test("a one-off check says when it saw only part of a company, and does not keep that answer", async () => {
  const { runAccountCheck } = await import("./accountCheck.ts");
  const page = (props: unknown) => new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props } })}</script>`);
  answer = (u) => u.hostname !== "hiring.cafe" ? new Response("{}", { status: 404 }) : u.searchParams.get("page") ? new Response("x", { status: 502 })
    : page({ totalJobs: 100, initialJobs: Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, apply_url: `https://partial.example/${i}`, job_information: { title: "Engineer" }, v5_processed_job_data: { company_name: "Partial" } })) });
  const [r] = await runAccountCheck(["partial-company.com"], { keywords: [] } as Parameters<typeof runAccountCheck>[1]);
  assert.equal(r!.matched, 25);
  assert.match(r!.errors?.join() ?? "", /stopped at page 2/);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM account_cache").get() as { c: number }).c, 0);
});

test("a one-off check says when a job board did not answer, and does not keep that answer", async () => {
  const { runAccountCheck } = await import("./accountCheck.ts");
  db.exec("DELETE FROM ats_boards; DELETE FROM account_cache");
  answer = (u) => u.hostname === "hiring.cafe" ? new Response('<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"notInDatabase":true}}}</script>')
    : new Response("{}", { status: u.hostname.endsWith("lever.co") ? 503 : 404 });
  const [r] = await runAccountCheck(["quietcompany.com"], { keywords: [] } as Parameters<typeof runAccountCheck>[1]);
  assert.match(r!.errors?.join() ?? "", /lever.* did not answer/);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM account_cache").get() as { c: number }).c, 0);
});

test("a mistyped number setting falls back to its default instead of freezing", () => {
  for (const [raw, want] of [["abc", 8], ["", 8], ["-3", 1], ["0", 1], ["12", 12], [" 5 ", 5]] as const) {
    process.env.T_NUM = raw; assert.equal(envNum("T_NUM", 8, 1), want, JSON.stringify(raw));
  }
});

test("a note after a value in .env is not part of the value", () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-env-"));
  try {
    writeFileSync(join(dir, ".env"), 'A=24   # requests at once\nB="x # y"\nC=https://h/p#frag\n');
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "src", "env.ts")).href)}); console.log(JSON.stringify([process.env.A, process.env.B, process.env.C]))`],
      { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs")).href}` } });
    assert.ok(r.stdout.includes('["24","x # y","https://h/p#frag"]'), r.stdout + r.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a page without an end is cut off by size", async () => {
  const endless = new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536)); } }));
  await assert.rejects(readText(endless, 1024 * 1024), /larger than 1 MB/);
  assert.equal(await readText(new Response("caf\u00e9")), "caf\u00e9");
});
