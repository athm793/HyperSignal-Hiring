// Regression tests for companyNameMatches — the shared whole-word name matcher that guards the
// name-keyed producers (news, Product Hunt, WARN) against false-positive substring matches.
// Run: npx tsx --test src/signals/company.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { companyNameMatches, companyEntityMatches, isUsableCompanyName, cleanTitle } from "./company.ts";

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
  // The free-text matcher USED to accept all three, which is why the two were separated. It now
  // rejects this shape too, by its own prepended-qualifier rule — a capitalised word running into
  // the match means the text names something else. Belt and braces, not a reason to merge them.
  assert.equal(companyNameMatches("Stripe", "Pantera Opportunities Fund SP Stripe"), false);
  // The two still answer DIFFERENT questions, and this is the case that shows it: a headline can be
  // about a company without the company's name being a prefix of the headline.
  assert.equal(companyNameMatches("Stripe", "payments company Stripe expands into lending"), true,
    "free text: the brand appears as a whole word, after a lowercase word — a real mention");
  assert.equal(companyEntityMatches("Stripe", "payments company Stripe expands into lending"), false,
    "entity: a legal name is built by appending to the brand, so this is not Stripe's registered name");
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

// ---- Page-furniture names ------------------------------------------------------------------------
// These come from a real failure in the audit snapshot, not a hypothetical. ELEVEN unrelated freight
// companies resolved to the company name "Home" — their homepages are titled "Home" or "Home | X" —
// and WARN then matched that against "Home Express Delivery Service, LLC" and "Home Depot U.S.A, Inc."
// on the word-bounded prefix rule, filing 25 false layoff signals per notice across 13 companies that
// were not laying anyone off. Three more resolved to "Cloudflare" off an "Attention Required! |
// Cloudflare" interstitial, because the title splitter takes the shorter side.
//
// "Home" is 4 characters, so it cleared the existing length floor. The floor is a proxy for
// distinctiveness and a common word has none — hence a stoplist, not a longer floor.
test("a page-furniture title is not a usable company name", () => {
  for (const junk of ["Home", "home", "HOME", "Home ", "Welcome", "Index", "Untitled", "coming soon",
                      "Just a moment...", "Attention Required", "Access Denied",
                      "404 Not Found", "Checking your browser"]) {
    assert.equal(isUsableCompanyName(junk), false, `"${junk}" must never become a company identity`);
  }
});

test("a real company name is still usable, including short and punctuated ones", () => {
  for (const real of ["Stripe", "Home Depot U.S.A, Inc.", "AFL Inc", "Rakuten", "3M", "Ramp",
                      "Homebase", "Homeward", "楽天"]) {
    assert.equal(isUsableCompanyName(real), true, `"${real}" is a real name and must be kept`);
  }
});

test("the WARN mis-attribution cannot happen again", () => {
  // The exact pair that produced 25 wrong signals.
  assert.equal(companyEntityMatches("Home", "Home Express Delivery Service, LLC"), false);
  assert.equal(companyEntityMatches("Home", "Home Depot U.S.A, Inc."), false);
  assert.equal(companyEntityMatches("Home |", "Home Depot U.S.A, Inc."), false);
  // And the same name must not make a headline "about" these companies.
  assert.equal(companyNameMatches("Home", "Home Depot announces 797 layoffs"), false);
  assert.equal(companyNameMatches("Cloudflare", "Cloudflare raises $100M"), true,  // the real Cloudflare still matches
    "the stoplist must not blind us to the company that actually IS named Cloudflare — it only stops "
    + "that name being INVENTED for someone else by the resolver");
  // A genuine prefix match that should still work.
  assert.equal(companyEntityMatches("Home Depot", "Home Depot U.S.A, Inc."), true);
});

test("a page-furniture title cannot verify a guessed domain either", () => {
  // domainResolver.ts:136 accepts a candidate domain when the site's own <title> matches the company
  // name — in EITHER direction, so that title "Everhope" verifies "Everhope Oncology". The reverse
  // direction is what made this dangerous: a candidate homepage titled "Home" would have verified
  // itself as the company "Home Health Services", attaching a WRONG domain — and the domain is the
  // key every signal producer works from, so one bad guess mis-targets that company entirely.
  // Guarding companyNameMatches at the choke point closed this path as well as the WARN one.
  assert.equal(companyNameMatches("Home", "Home Health Services"), false);
  assert.equal(companyNameMatches("Welcome", "Welcome Break Holdings"), false);
  assert.equal(companyNameMatches("Everhope", "Everhope Oncology"), true, "real prefix verification must still work");
});

// ── Headline matching: a whole-word hit is necessary but not sufficient ────────────────────────
//
// Measured on the 154 news signals this app had actually emitted: 73 of them — 47% — were about a
// DIFFERENT organisation whose name merely contains the watched company's. Every headline below is
// one of those real signals, or a real one that must keep working.
//
// Two shapes covered all 73, and both are decidable from the headline alone.

test("a PREPENDED capitalised word means the headline is about a different entity", () => {
  // Each of these was a live signal filed under the company on the left.
  assert.equal(companyNameMatches("Armour", "Under Armour and 424 Unveil Collaborative Capsule"), false);
  assert.equal(companyNameMatches("Global Forwarding", "DHL Global Forwarding expands Transpacific air cargo capacity"), false);
  assert.equal(companyNameMatches("Alliance", "Western Alliance Launches WA VenueX for Round-the-Clock Settlement"), false);
  assert.equal(companyNameMatches("Alliance", "Chey Tae-won Unveils $500 Billion AI Alliance"), false);
  assert.equal(companyNameMatches("Affiliated", "Center for Military Affiliated Students receives enhanced technology"), false);
  assert.equal(companyNameMatches("Counselor", "DepEd to hire 10,000 School Counselor Associates nationwide"), false);
  assert.equal(companyNameMatches("Sealion", "BYD Sealion 7 and Seal depart Chinese market"), false);
  assert.equal(companyNameMatches("Triumph", "Youth Triumph: India's Education Minister Resigns Amid Protests"), false);
});

test("APPENDED words are the company's own fuller name and must still match", () => {
  // The asymmetry is the whole point: qualifiers get appended to a brand, never prepended. Blocking
  // trailing words would silence the genuine stories below, which is a worse trade than the noise.
  assert.equal(companyNameMatches("Expeditors", "Expeditors International to lay off 230 tech workers"), true);
  assert.equal(companyNameMatches("C.H. Robinson", "C.H. Robinson Worldwide (CHRW) Nears Earnings"), true);
  assert.equal(companyNameMatches("Werner Enterprises", "Werner Enterprises (WERN) Faces A Fresh Test"), true);
  assert.equal(companyNameMatches("Wix.com", "Wix.com (WIX) Expands Elavon Partnership"), true);
});

test("the match must be capitalised like a name, not read as prose", () => {
  assert.equal(companyNameMatches("US Services", "US services activity expands in June"), false);
  assert.equal(companyNameMatches("Home Base", "Bridger Ski Foundation launches fundraiser for first permanent home base"), false);
  assert.equal(companyNameMatches("Beta", "Matari Audio releases free public beta of BUFFR"), false);
  assert.equal(companyNameMatches("Logistics Services", "Expeditors expands aircraft on ground logistics services"), false);
  // …and the same words AS a name still match.
  assert.equal(companyNameMatches("Home Base", "City launches deed-restriction program dubbed Home Base Steamboat"), true);
});

test("a mention after a lowercase word is still a mention", () => {
  // The rule keys on CAPITALISATION of the preceding word, not on there being one — otherwise every
  // mid-sentence mention would be lost.
  assert.equal(companyNameMatches("Stripe", "fintech firm Stripe raises at a $90B valuation"), true);
  assert.equal(companyNameMatches("Expeditors", "logistics group Expeditors expands AOG service"), true);
});

// ---------------------------------------------------------------------------------------------
// The title path. resolveCompanyName falls to the homepage <title> when the jobs DB has no company
// string for the domain, and whatever comes out becomes that company's identity for every
// name-keyed producer. Two families of title are not a company name, and both were found live.
// ---------------------------------------------------------------------------------------------

test("a website builder's default title is not the company's name", () => {
  // bay2main.com is a freight company whose site is built on Wix and titled "Wix". That name
  // matched the App Store seller "WIX.COM, INC." and Wix's own app was filed as evidence that a
  // freight forwarder had shipped one. Caught while repairing 135 stored app attributions.
  assert.equal(cleanTitle("Wix", "bay2main.com"), "");
  assert.equal(cleanTitle("Squarespace", "someco.com"), "");
  assert.equal(cleanTitle("GoDaddy", "someco.com"), "");
  assert.equal(cleanTitle("Shopify", "someco.com"), "");
});

test("the builder stoplist is title-only — the builders are real companies", () => {
  // Same care the CDN list takes. Rejecting these everywhere would make Wix unmatchable against
  // Wix's own funding round. The domain stem is where every one of them lands instead.
  // (Not "Wix" itself — three characters is under the matcher's distinctiveness floor, which is a
  // separate rule and would make this test pass for the wrong reason.)
  assert.equal(companyNameMatches("Shopify", "Shopify raises guidance"), true);
  assert.equal(companyEntityMatches("Squarespace", "Squarespace, Inc."), true);
  // And Wix's OWN domain loses nothing by the rejection: the title is refused, the resolver falls
  // through to the domain stem, and the stem is "Wix".
  assert.equal(cleanTitle("Wix.com | Create a Website", "wix.com"), "");
});

test("an interstitial vendor's title is not the company's name either", () => {
  // The pre-existing half of the same rule, pinned so a refactor of the shared branch can't drop it.
  assert.equal(cleanTitle("Attention Required! | Cloudflare", "someco.com"), "");
  assert.equal(cleanTitle("Just a moment...", "someco.com"), "");
  assert.equal(cleanTitle("Home", "someco.com"), "");
  assert.equal(cleanTitle("Home |", "someco.com"), "");
});

test("a real title still survives the stoplists", () => {
  assert.equal(cleanTitle("Expeditors International", "expeditors.com"), "Expeditors International");
  assert.equal(cleanTitle("Cloud Monitoring as a Service | Datadog", "datadoghq.com"), "Datadog");
});
