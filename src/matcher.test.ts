// Keyword matching. This was `text.includes(kw)` — substring matching — which is wrong in both
// directions and silently so: an include keyword pulls in unrelated postings, an exclude keyword
// drops relevant ones, and nothing in the UI or the logs says a thing. Measured on a real title,
// "Senior Maintenance Technician - Retail, email chain trainer, Israel" substring-matched BOTH "ai"
// and "sr".
// Run: npx tsx --test src/matcher.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { keywordHit } from "./matcher.ts";

const JOB = "senior maintenance technician - retail, email chain trainer, israel";

test("a short keyword no longer matches the middle of an unrelated word", () => {
  assert.equal(keywordHit(JOB, "ai"), false, "'ai' must not match maintenance/retail/email/chain/trainer");
  assert.equal(keywordHit(JOB, "sr"), false, "'sr' must not match Israel");
  assert.equal(keywordHit(JOB, "rain"), false, "'rain' must not match trainer");
  assert.equal(keywordHit("AI Engineer wanted", "ai"), true, "but a real term still matches");
  assert.equal(keywordHit("Lead AI/ML Engineer", "ai"), true, "including next to punctuation");
});

test("longer keywords still prefix-match, which is the point of not using whole-word", () => {
  assert.equal(keywordHit("ReactJS developer", "react"), true);
  assert.equal(keywordHit("React Native engineer", "react"), true);
  assert.equal(keywordHit("Kubernetes admin", "kubernet"), true);
  // …but only from the START of a word. This is the half that was broken.
  assert.equal(keywordHit("counterreaction analyst", "react"), false, "not from inside another word");
});

test("keywords starting with punctuation are not broken by a word boundary", () => {
  // \b before "." means "between a word char and a non-word char", which is the opposite of what a
  // leading-punctuation keyword needs — so those get no leading boundary at all.
  assert.equal(keywordHit("Senior .NET developer", ".net"), true);
  assert.equal(keywordHit("C++ systems engineer", "c++"), true);
});

test("multi-word phrases work, and regex metacharacters are escaped not executed", () => {
  assert.equal(keywordHit("Supply Chain Manager", "supply chain"), true);
  assert.equal(keywordHit("Supply Chain Manager", "supply  chain"), false, "spacing is literal");
  // A keyword is user input. If it were interpolated raw it would be a regex injection: ".*" would
  // match everything and "(" would throw at match time, taking the whole run down.
  assert.equal(keywordHit("anything at all", ".*"), false);
  assert.doesNotThrow(() => keywordHit("anything", "("));
  assert.equal(keywordHit("100% remote", "100%"), true);
});

test("case is ignored in both directions", () => {
  assert.equal(keywordHit("SENIOR ENGINEER", "senior"), true);
  assert.equal(keywordHit("senior engineer", "SENIOR"), true);
});
