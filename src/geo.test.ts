// Tests for the country/name-normalisation layer. The safety property under test everywhere is
// "unknown ≠ US": geo may only answer when it is sure, because deriveState() and the matcher's
// country gate switch off US-specific behaviour on any non-null answer.
// Run: npx tsx --test src/geo.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { countryFromLocation, countryFromDomain, foldDiacritics, transliterate, stripLegalSuffix } from "./geo.ts";
import { deriveState } from "./normalize.ts";

test("an explicit country name wins over everything else", () => {
  assert.equal(countryFromLocation("Berlin, Germany"), "DE");
  assert.equal(countryFromLocation("London, United Kingdom"), "GB");
  assert.equal(countryFromLocation("Remote (India)"), "IN");
  assert.equal(countryFromLocation("Austin, TX, United States"), "US");
});

test("an unambiguous 2-letter code resolves; UK is folded to GB", () => {
  assert.equal(countryFromLocation("Paris, FR"), "FR");
  assert.equal(countryFromLocation("Tel Aviv, IL"), "IL");
  assert.equal(countryFromLocation("Bristol, UK"), "GB");
});

test("a code that is ALSO a US state abbreviation needs the city to agree", () => {
  assert.equal(countryFromLocation("Berlin, DE"), "DE");        // Berlin is a German city → Germany
  assert.equal(countryFromLocation("Mumbai, IN"), "IN");        // Mumbai is an Indian city → India
  assert.equal(countryFromLocation("Wilmington, DE"), null);    // unknown city → NOT Germany, stays US-parseable
  assert.equal(countryFromLocation("Indianapolis, IN"), null);
});

test("a bare world city resolves; an unknown location stays null", () => {
  assert.equal(countryFromLocation("Amsterdam"), "NL");
  assert.equal(countryFromLocation("Singapore"), "SG");
  assert.equal(countryFromLocation("Springfield"), null);
  assert.equal(countryFromLocation("Remote"), null);
  assert.equal(countryFromLocation(""), null);
  assert.equal(countryFromLocation(null), null);
});

test("deriveState no longer files foreign cities under a US state", () => {
  assert.equal(deriveState("Berlin, DE"), null);
  assert.equal(deriveState("Mumbai, IN"), null);
  assert.equal(deriveState("Munich, Germany"), null);
  assert.equal(deriveState("London, United Kingdom"), null);
});

test("deriveState is unchanged for every US location", () => {
  assert.equal(deriveState("Wilmington, DE"), "DE");
  assert.equal(deriveState("Indianapolis, IN"), "IN");
  assert.equal(deriveState("San Francisco, CA"), "CA");
  assert.equal(deriveState("Austin, Texas"), "TX");
  assert.equal(deriveState("Atlanta, Georgia"), "GA"); // "Georgia" the US state, not the country
  assert.equal(deriveState("New York, NY, United States"), "NY");
});

test("countryFromDomain reads the ccTLD and ignores generic TLDs", () => {
  assert.equal(countryFromDomain("monzo.co.uk"), "GB");
  assert.equal(countryFromDomain("acme.de"), "DE");
  assert.equal(countryFromDomain("flipkart.in"), "IN");
  assert.equal(countryFromDomain("stripe.com"), null);
  assert.equal(countryFromDomain(""), null);
});

test("foldDiacritics handles both decomposing and non-decomposing letters", () => {
  assert.equal(foldDiacritics("Société Générale"), "Societe Generale");
  assert.equal(foldDiacritics("Malmö"), "Malmo");
  assert.equal(foldDiacritics("Ørsted"), "Orsted");
  assert.equal(foldDiacritics("Straße"), "Strasse");
});

test("transliterate romanises Cyrillic/Greek and drops scripts it cannot romanise", () => {
  assert.equal(transliterate("Яндекс"), "yandeks");
  assert.equal(transliterate("Δέλτα"), "delta");
  assert.equal(transliterate("楽天"), ""); // honest blank, not a bad guess
});

test("stripLegalSuffix strips international legal forms without eating real names", () => {
  assert.equal(stripLegalSuffix("Monzo Bank Limited"), "Monzo Bank");
  assert.equal(stripLegalSuffix("Zalando SE"), "Zalando");           // Societas Europaea
  assert.equal(stripLegalSuffix("Acme GmbH"), "Acme");
  assert.equal(stripLegalSuffix("Acme GmbH & Co. KG"), "Acme");
  assert.equal(stripLegalSuffix("Adyen N.V."), "Adyen");
  assert.equal(stripLegalSuffix("Infosys Pvt Ltd"), "Infosys");
  assert.equal(stripLegalSuffix("トヨタ株式会社"), "トヨタ");
  assert.equal(stripLegalSuffix("Limited Brands"), "Limited Brands"); // suffix only strips at the END
  assert.equal(stripLegalSuffix("Ltd"), "Ltd");                       // never returns empty
});

// A location that names TWO different countries is not evidence for either. Picking one used to
// both name the wrong country and null out deriveState, so the job silently stopped matching a
// US-scoped search — a common remote/ATS posting shape.
test("a location naming two countries is not confident, so the US state fallback still works", () => {
  assert.equal(countryFromLocation("San Francisco, CA, United States; London, United Kingdom"), null);
  assert.equal(countryFromLocation("New York, NY / London, UK"), null);
  assert.equal(deriveState("San Francisco, CA, United States; London, United Kingdom"), "CA");
  assert.equal(deriveState("New York, NY / London, UK"), "NY");
  // Two mentions of the SAME country are still confident.
  assert.equal(countryFromLocation("Berlin, Germany or Munich, Germany"), "DE");
  assert.equal(countryFromLocation("Remote — USA, United States"), "US");
});
