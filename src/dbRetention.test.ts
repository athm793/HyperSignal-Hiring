// The retention and lifecycle paths: dbPurgeOldJobs (hard delete by age), dbSweepClosed (mark
// disappeared jobs closed), dbPurgeOrphans (drop matches for deleted clients).
//
// dbPurgeOldJobs is the only scheduled HARD DELETE in the app — it runs unattended at 3am from
// startMaintenance, driven by a retention setting, against rows nobody is looking at. There is no
// confirmation and no undo, so the two things that matter are that it deletes exactly the rows past
// the cutoff (an off-by-one on the date is unnoticeable and unrecoverable) and that it leaves no
// orphans in the four side tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import { db, dbPurgeOldJobs, dbSweepClosed, dbPurgeOrphans } from "./db.ts";

const insAged = db.prepare(
  `INSERT OR REPLACE INTO raw_jobs (id, external_id, source, title, company, url, domain, status, seen_at, posted_at, last_seen_at, expires_at)
   VALUES (?, ?, 'hiringcafe', 'Engineer', 'Test Co', ?, 'acme.com', ?, datetime('now', ?), datetime('now', ?), datetime('now', ?), ?)`);
const insMatch = db.prepare("INSERT OR IGNORE INTO matches (job_id, client, match_reason, delivered) VALUES (?, ?, 'test', 0)");
const insTech = db.prepare("INSERT OR IGNORE INTO job_technologies (job_id, tech_id) VALUES (?, 1)");

const n = (sql: string, ...p: string[]) => (db.prepare(sql).get(...p) as { c: number }).c;
const reset = () => {
  for (const t of ["matches", "job_technologies", "job_origins"])
    db.prepare(`DELETE FROM ${t} WHERE job_id LIKE 'ret-%'`).run();
  db.prepare("DELETE FROM raw_jobs WHERE id LIKE 'ret-%'").run();
  db.prepare("DELETE FROM matches WHERE client LIKE 'ret-%'").run();
};

/** Seed a job whose age (in days) is exactly `ageDays`, with a match and a tech row attached. */
const seedAged = (id: string, ageDays: number, status = "open") => {
  const off = `-${ageDays} days`;
  insAged.run(id, id, `https://example.com/${id}`, status, off, off, off, null);
  insMatch.run(id, "ret-client"); insTech.run(id);
};

test("purge deletes only jobs PAST the cutoff, and leaves the boundary alone", () => {
  reset();
  seedAged("ret-old", 100);   // well past
  seedAged("ret-new", 1);     // well inside
  const deleted = dbPurgeOldJobs(30);
  assert.equal(deleted, 1, "exactly the one old job");
  assert.equal(n("SELECT COUNT(*) c FROM raw_jobs WHERE id = 'ret-old'"), 0);
  assert.equal(n("SELECT COUNT(*) c FROM raw_jobs WHERE id = 'ret-new'"), 1, "a recent job must survive");
  reset();
});

test("purge leaves no orphans behind", () => {
  // Four side tables, cleaned by hand. An orphaned jobs_fts row still MATCHes a fuzzy search, so a
  // purged job would reappear through the search box.
  reset();
  seedAged("ret-old", 100);
  assert.equal(n("SELECT COUNT(*) c FROM matches WHERE job_id = 'ret-old'"), 1, "fixture must have a match");
  assert.equal(n("SELECT COUNT(*) c FROM job_technologies WHERE job_id = 'ret-old'"), 1, "fixture must have a tech row");
  dbPurgeOldJobs(30);
  assert.equal(n("SELECT COUNT(*) c FROM matches WHERE job_id = 'ret-old'"), 0, "orphaned match");
  assert.equal(n("SELECT COUNT(*) c FROM job_technologies WHERE job_id = 'ret-old'"), 0, "orphaned tech row");
  assert.equal(n("SELECT COUNT(*) c FROM jobs_fts WHERE job_id = 'ret-old'"), 0, "orphaned search-index row");
  reset();
});

test("purge with nothing old enough deletes nothing and returns 0", () => {
  reset();
  seedAged("ret-new", 1);
  assert.equal(dbPurgeOldJobs(30), 0);
  assert.equal(n("SELECT COUNT(*) c FROM raw_jobs WHERE id = 'ret-new'"), 1);
  reset();
});

test("the cutoff compares instants, not text — the boundary day is not silently spared", () => {
  // The cutoff `datetime('now','-30 days')` renders "2026-06-29 12:00:00" with a SPACE, while stored
  // dates are ISO with a T. 'T' (0x54) sorts above ' ' (0x20), so under plain text comparison EVERY
  // row on the cutoff day counted as newer than the cutoff regardless of its actual time — the
  // retention window was silently a day wider than the setting said. 704 rows on production.
  //
  // This job is one hour PAST the cutoff instant but lands on the cutoff calendar day, which is the
  // only shape where text comparison and instant comparison disagree.
  reset();
  const pastCutoff = new Date(Date.now() - (30 * 86_400_000 + 3_600_000)).toISOString();
  insAged.run("ret-boundary", "ret-boundary", "https://example.com/ret-boundary", "open", "-1 days", "-1 days", "-1 days", null);
  db.prepare("UPDATE raw_jobs SET posted_at = ? WHERE id = 'ret-boundary'").run(pastCutoff);
  assert.equal(dbPurgeOldJobs(30), 1, "a job an hour past the cutoff must be deleted, not spared by its T");
  reset();
});

test("the sweep closes jobs not seen for the stale window, and stamps closed_at", () => {
  reset();
  seedAged("ret-stale", 60);   // last_seen_at 60 days ago
  seedAged("ret-fresh", 1);
  const { stale } = dbSweepClosed(14);
  assert.ok(stale >= 1, "the 60-day-old job must be closed");
  const row = db.prepare("SELECT status, closed_at FROM raw_jobs WHERE id = 'ret-stale'").get() as { status: string; closed_at: string | null };
  assert.equal(row.status, "closed");
  assert.ok(row.closed_at, "closing without stamping closed_at breaks the open/closed invariant");
  const fresh = db.prepare("SELECT status FROM raw_jobs WHERE id = 'ret-fresh'").get() as { status: string };
  assert.equal(fresh.status, "open", "a job seen yesterday must stay open");
  reset();
});

test("the sweep closes a job past its explicit expiry", () => {
  reset();
  insAged.run("ret-exp", "ret-exp", "https://example.com/ret-exp", "open", "-1 days", "-1 days", "-1 days",
    new Date(Date.now() - 86_400_000).toISOString());
  const { expired } = dbSweepClosed(14);
  assert.ok(expired >= 1);
  assert.equal((db.prepare("SELECT status FROM raw_jobs WHERE id = 'ret-exp'").get() as { status: string }).status, "closed");
  reset();
});

test("the sweep is idempotent — a second pass closes nothing new", () => {
  reset();
  seedAged("ret-stale", 60);
  dbSweepClosed(14);
  const second = dbSweepClosed(14);
  assert.equal(second.stale, 0, "an already-closed job must not be re-closed, or closed_at would keep moving");
  reset();
});

test("orphan purge drops matches for clients that no longer exist, and spares real ones", () => {
  reset();
  seedAged("ret-keep", 1);
  db.prepare("INSERT OR REPLACE INTO clients (name, config, updated_at) VALUES ('ret-real', '{}', datetime('now'))").run();
  insMatch.run("ret-keep", "ret-real");     // client exists
  insMatch.run("ret-keep", "ret-ghost");    // client was deleted
  const dropped = dbPurgeOrphans();
  assert.ok(dropped >= 1, "the ghost client's match must be dropped");
  assert.equal(n("SELECT COUNT(*) c FROM matches WHERE client = 'ret-ghost'"), 0);
  assert.equal(n("SELECT COUNT(*) c FROM matches WHERE client = 'ret-real'"), 1, "a live client's match must survive");
  db.prepare("DELETE FROM clients WHERE name = 'ret-real'").run();
  reset();
});
