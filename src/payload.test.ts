// Output formatting must be IDENTICAL on every outbound channel. It was not: both the webhook and the
// CSV exports read the same rows from the same database, but only the webhook normalised timestamps
// and the source label. The same field arrived with a different value depending on how you asked for
// it, and the timestamp half was a bug that had already been FOUND and FIXED — on one channel.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { asIso, publicSource } from "./payload.ts";

test("a SQLite timestamp becomes a real UTC instant", () => {
  // Stored as UTC but with no T and no Z, so `new Date(v)` and Excel both read it as LOCAL time —
  // measured 5.5 hours off in this timezone. Lossless correction, not a reinterpretation.
  assert.equal(asIso("2026-07-25 12:34:35"), "2026-07-25T12:34:35.000Z");
  assert.equal(new Date(asIso("2026-07-25 12:34:35")!).toISOString(), "2026-07-25T12:34:35.000Z");
});

test("values already ISO, empty, or of an unknown shape are left alone", () => {
  assert.equal(asIso("2026-07-25T12:34:35.000Z"), "2026-07-25T12:34:35.000Z");
  assert.equal(asIso("2026-07-25T12:34:35+05:30"), "2026-07-25T12:34:35+05:30", "an offset must survive");
  assert.equal(asIso(null), null);
  assert.equal(asIso(""), null);
  assert.equal(asIso("2026-07-25"), "2026-07-25", "a bare date is not guessed at");
  assert.equal(asIso("last Tuesday"), "last Tuesday", "never invent an instant from an unknown format");
});

test("internal source labels are collapsed, and the ATS board slug is not leaked", () => {
  assert.equal(publicSource("hcorg"), "hiringcafe", "an /org/ scan IS hiring.cafe data");
  assert.equal(publicSource("ats:greenhouse:acme-corp"), "ats", "the vendor's board slug stays internal");
  assert.equal(publicSource("hiringcafe"), "hiringcafe");
  assert.equal(publicSource("craigslist"), "craigslist");
  assert.equal(publicSource(null), "");
});
