// The Jobs database: actions on "everything that matches" must do what they report, and editing or
// merging a job must not leave the rest of the app describing the old one.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, upsertJob, dbTagJobOrigin, dbBulkDeleteJobs, dbDedupeJobs, dbUpdateJob, dbAdminJobs, dbPurgeOldJobs, dbWasPurged, dbSetStar,
  registerTechTagger, dbSaveSettings, dbGetSettings, dbMigrate, type AdminJobFilter } from "./db.ts";
import { runSource } from "./ingest.ts";
import { registry } from "./sources/index.ts";
import type { RawJob } from "./types.ts";

await dbMigrate();
const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
const job = (id: string, title: string, over: Partial<RawJob> = {}): RawJob => ({ id, source: "ats:x", externalId: id, title, company: "Acme", location: null, state: null,
  remote: false, url: `https://e.example/${id}`, postedAt: null, domain: "acme.com", raw: { seniority: "Senior Level" }, ...over });
db.exec("INSERT INTO technologies (id, name, canonical) VALUES (900001, 'Python', 'zz-python')");
registerTechTagger((id, text) => { if (/python/i.test(text)) db.prepare("INSERT OR IGNORE INTO job_technologies (job_id, tech_id) VALUES (?, 900001)").run(id); return 0; });
beforeEach(() => { for (const t of ["matches", "job_origins", "job_technologies", "jobs_fts", "raw_jobs", "purged_jobs"]) db.exec(`DELETE FROM ${t}`); });

test("'Delete all matching' deletes the jobs themselves, whatever the filter looks at", () => {
  const filters: Array<[string, AdminJobFilter]> = [
    ["matched", { hasMatches: "yes" }], ["technology", { tech: ["Python"] }], ["fuzzy search", { q: "engineers", fuzzy: true }], ["plain search", { q: "Engineer" }],
    ["came from a check", { query: { combinator: "AND", children: [{ field: "monitor", op: "is", value: ["ac:1"] }] } }],
    ["seniority", { seniority: ["Senior Level"] }],
  ];
  for (const [name, filter] of filters) {
    beforeEachClean();
    for (const i of [1, 2, 3]) {
      upsertJob(job(`t${i}`, `Python Engineer ${i}`)); dbTagJobOrigin(`t${i}`, "ac:1");
      db.prepare("INSERT INTO matches (job_id, client) VALUES (?, 'm')").run(`t${i}`);
    }
    upsertJob(job("keep", "Clerk", { raw: null }));
    assert.equal(dbBulkDeleteJobs({ filter }), 3, name);
    assert.deepEqual((db.prepare("SELECT id FROM raw_jobs").all() as { id: string }[]).map((r) => r.id), ["keep"], name);
    for (const t of ["matches", "job_origins", "job_technologies"]) assert.equal(one(`SELECT COUNT(*) c FROM ${t}`), 0, `${name}: ${t}`);
    assert.equal(one("SELECT COUNT(*) c FROM jobs_fts"), 1, name);
  }
});
function beforeEachClean() { for (const t of ["matches", "job_origins", "job_technologies", "jobs_fts", "raw_jobs"]) db.exec(`DELETE FROM ${t}`); }

test("removing duplicates keeps your star and the description, whichever copy had them", () => {
  upsertJob(job("a", "Engineer", { raw: null, company: null, domain: null })); upsertJob(job("b", "Engineer", { raw: { description: "Knows Python well" } }));
  db.exec("UPDATE raw_jobs SET dedup_key = 'same'; UPDATE raw_jobs SET seen_at = datetime('now', '-3 days'), domain = 'acme.com' WHERE id = 'a'");
  dbSetStar("b", true);
  assert.deepEqual(dbDedupeJobs(), { groups: 1, removed: 1 });
  const [r] = dbAdminJobs({ q: "python", fuzzy: true, limit: 5, offset: 0 }) as Array<{ id: string; starred: number; company: string }>;
  assert.deepEqual([r?.id, Number(r?.starred), r?.company], ["a", 1, "Acme"]);
});

test("an edited job is tagged by its new text, and closing it says when", () => {
  upsertJob(job("a", "Python Engineer"));
  dbUpdateJob("a", { title: "Gardener", status: "closed" });
  assert.equal(one("SELECT COUNT(*) c FROM job_technologies"), 0);
  assert.equal(one("SELECT COUNT(*) c FROM raw_jobs WHERE status = 'closed' AND closed_at IS NOT NULL"), 1);
  dbUpdateJob("a", { status: "open" });
  assert.equal(one("SELECT COUNT(*) c FROM raw_jobs WHERE closed_at IS NULL"), 1);
});

test("a job deleted for its age does not come back as new while it is still listed; a starred one is kept", async () => {
  const old = new Date(Date.now() - 60 * 864e5).toISOString();
  dbSaveSettings({ ...dbGetSettings(), retentionMode: "delete", retentionDays: 30 });
  const real = registry.craigslist!;
  registry.craigslist = async () => [job("old", "Engineer", { source: "craigslist:x", postedAt: old }), job("star", "Engineer", { source: "craigslist:x", postedAt: old })];
  const client = { name: "m", active: true, search: { keywords: ["engineer"] } } as never;
  const run = () => runSource("m", { type: "craigslist", interval: "" }, [client]);
  try {
    assert.equal((await run()).matched, 2);
    dbSetStar("star", true);
    assert.equal(dbPurgeOldJobs(30), 1);
    const again = (over: object) => job("old", "Engineer", { source: "craigslist:x", ...over } as never);
    assert.equal(dbWasPurged(again({ postedAt: old }), 30), true);
    assert.equal(dbWasPurged(again({ postedAt: old }), 90), false, "jobs are kept for longer now");
    assert.equal(dbWasPurged(again({ postedAt: new Date().toISOString() }), 30), false, "posted again today");
    assert.equal(dbWasPurged(again({ postedAt: old, dedupKey: "https://e.example/old?utm=2" }), 30), true, "its address changed");
    assert.equal((await run()).fresh, 0);
    assert.deepEqual((db.prepare("SELECT id FROM raw_jobs").all() as { id: string }[]).map((r) => r.id), ["star"]);
  } finally { registry.craigslist = real; dbSaveSettings({ ...dbGetSettings(), retentionMode: "off" }); }
});
