// Regression tests for companyNameMatches — the shared whole-word name matcher that guards the
// name-keyed producers (news, Product Hunt, WARN) against false-positive substring matches.
// Run: npx tsx --test src/signals/company.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { companyNameMatches, companyEntityMatches } from "./company.ts";

test("rejects short / stem names that are too generic to match safely", () => {
  assert.equal(companyNameMatches("Box", "Dropbox launches new API"), false); // < 4 chars
  assert.equal(companyNameMatches("Co", "Costco earnings"), false);
});

test("rejects a name that is only a substring of a larger word", () => {
  assert.equal(companyNameMatches("Ramp", "Snowplow clears the on-ramp"), false); // hyphen ≠ boundary
  assert.equal(companyNameMatches("Meta", "Metabolic Labs cuts staff"), false);   // inside a word
  assert.equal(companyNameMatches("Apple", "Applebee's closes locations"), false);
});

test("matches the name as a whole word / phrase", () => {
  assert.equal(companyNameMatches("Ramp", "Ramp raises $150M Series D"), true);
  assert.equal(companyNameMatches("Ramp", "Fintech startup Ramp, valued at $8B"), true); // trailing comma
  assert.equal(companyNameMatches("Acme Corp", "Acme Corp names new CFO"), true);        // multi-word phrase
  assert.equal(companyNameMatches("Datadog", "\"Datadog\" acquires observability startup"), true); // quoted
});

test("case-insensitive", () => {
  assert.equal(companyNameMatches("stripe", "STRIPE expands to Brazil"), true);
});

// ── non-Latin + accented names (the app monitors companies worldwide, not just US/UK ones) ──

test("accents fold on both sides, so either spelling finds the other", () => {
  assert.equal(companyNameMatches("Société Générale", "Societe Generale posts record quarter"), true);
  assert.equal(companyNameMatches("Societe Generale", "Société Générale posts record quarter"), true);
  assert.equal(companyNameMatches("Malmö Energi", "Malmo Energi opens new plant"), true);
});

test("Han names match at 2 characters and respect a Japanese particle", () => {
  assert.equal(companyNameMatches("楽天", "楽天が新サービスを発表"), true);   // particle が follows
  assert.equal(companyNameMatches("楽天", "楽天、100億円を調達"), true);      // ideographic comma
});

test("a Han name does NOT match a longer company containing it", () => {
  assert.equal(companyNameMatches("楽天", "楽天モバイルが値下げ"), false);    // 楽天モバイル is a different company
});

test("Hangul names match at 3 characters with a particle", () => {
  assert.equal(companyNameMatches("카카오", "카카오가 신규 투자를 유치했다"), true);
  assert.equal(companyNameMatches("카카오", "카카오뱅크가 상장한다"), false); // 카카오뱅크 is a different company
});

test("Cyrillic names still need a real word boundary", () => {
  assert.equal(companyNameMatches("Яндекс", "Яндекс запускает новый сервис"), true);
  assert.equal(companyNameMatches("Яндекс", "ЯндексМаркет запускает"), false);
});

test("short non-Latin names below their script's floor are still rejected", () => {
  assert.equal(companyNameMatches("楽", "楽天が発表"), false);   // 1 Han char
  assert.equal(companyNameMatches("카카", "카카오가 발표"), false); // 2 Hangul chars
});

// 的 is a possessive particle in Chinese but a productive ADJECTIVE suffix in Japanese, so treating
// it as a name boundary made any 2-character Han name match an ordinary word built from it.
test("的 is not a name boundary — 楽天的 (optimistic) is not Rakuten", () => {
  assert.equal(companyNameMatches("楽天", "楽天的な予測が広がる"), false);
  assert.equal(companyNameMatches("楽天", "楽天が新サービスを発表"), true);   // real particle still matches
  assert.equal(companyNameMatches("阿里巴巴", "阿里巴巴和腾讯が提携"), true); // 和 ("and") still matches
});

// ── companyEntityMatches — name-vs-name, NOT name-vs-text ────────────────────────────────────────
// These exist because the free-text matcher was used for registry lookups, where "does the brand
// appear as a word inside this legal name?" is the wrong question. Every false case below was
// accepted by companyNameMatches; the first one shipped a real wrong signal.

test("a registry name that merely ENDS with the brand is not the brand", () => {
  // Observed live: EDGAR full-text search returned this filer for company "Stripe", and the feed
  // reported the fund's Form D as Stripe raising money.
  assert.equal(companyEntityMatches("Stripe", "Pantera Opportunities Fund SP Stripe"), false);
  assert.equal(companyEntityMatches("Notion", "Microsoft Corp - Notion Division"), false);
  assert.equal(companyEntityMatches("Ramp", "Sequoia Capital Global Growth Ramp"), false);
  // …and the free-text matcher does accept them, which is exactly why the two are separate.
  assert.equal(companyNameMatches("Stripe", "Pantera Opportunities Fund SP Stripe"), true);
});

test("qualifiers APPENDED to the brand still match — that is how legal names are built", () => {
  assert.equal(companyEntityMatches("Notion", "Notion Labs, Inc."), true);
  assert.equal(companyEntityMatches("Monzo", "MONZO BANK LIMITED"), true);
  assert.equal(companyEntityMatches("Datadog", "Datadog Holdings LLC"), true);
  assert.equal(companyEntityMatches("Notion Labs", "Notion"), true);          // either direction
  assert.equal(companyEntityMatches("Trade Desk", "The Trade Desk, Inc."), true); // leading article
  assert.equal(companyEntityMatches("Zalando", "Zalando SE"), true);          // non-English suffix
});

test("a prefix must end on a word boundary", () => {
  assert.equal(companyEntityMatches("Note", "Notebook Labs"), false);
  assert.equal(companyEntityMatches("Cloud", "Cloudflare"), false);
  assert.equal(companyEntityMatches("Face", "Facebook Inc"), false);
});

test("entity matching keeps the same length floor and folds accents", () => {
  assert.equal(companyEntityMatches("Box", "Box, Inc."), false);              // 3 letters, too short
  assert.equal(companyEntityMatches("Societe Generale", "Société Générale S.A."), true);
  assert.equal(companyEntityMatches("", "Anything Ltd"), false);
});

test("CJK entity names need no space to be a prefix", () => {
  assert.equal(companyEntityMatches("楽天", "楽天株式会社"), true);   // 株式会社 is stripped as a suffix
  assert.equal(companyEntityMatches("楽天", "日本楽天"), false);      // brand is not the prefix
});
