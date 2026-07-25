// Classify tables for the two headline-driven producers. The app now fetches local-language Google
// News editions and GDELT's worldwide index, so a headline in German or Japanese has to classify the
// same as its English equivalent — otherwise we pay for the fetch and file everything under "other".
// Run: npx tsx --test src/signals/classify.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "./news.ts";
import { looksLikeFunding } from "./gdelt.ts";

const NEWS: Array<[string, string]> = [
  // English (the pre-existing behaviour — must not regress)
  ["Ramp raises $150M Series D", "news-funding"],
  ["Acme lays off 200 staff", "news-layoffs"],
  ["Acme appoints new CFO", "news-leadership"],
  ["Acme partners with Stripe", "news-partnership"],
  ["Acme opens a new office in Denver", "news-expansion"],
  ["Acme launches in Germany", "news-expansion"],   // capitalised country → expansion, not launch
  ["Acme unveils new AI platform", "news-launch"],
  ["Acme wins industry award", "news-other"],       // unclassified stays unclassified
  // German
  ["Acme schließt Finanzierungsrunde über 20 Millionen Euro ab", "news-funding"],
  ["Acme kündigt Stellenabbau an", "news-layoffs"],
  ["Acme ernennt neuen Finanzvorstand", "news-leadership"],
  ["Acme expandiert nach Österreich", "news-expansion"],
  // French / Spanish / Italian / Dutch
  ["Acme lève des fonds pour son expansion", "news-funding"],
  ["Acme annonce une levée de fonds de 10 millions", "news-funding"],
  ["Acme despide a 100 empleados", "news-layoffs"],
  ["Acme se asocia con Telefónica", "news-partnership"],
  ["Acme apre una sede a Milano", "news-expansion"],
  ["Acme haalt 5 miljoen op bij investeerders", "news-funding"],
  // Japanese / Korean
  ["Acmeが10億円を調達", "news-funding"],
  ["Acme、人員削減を発表", "news-layoffs"],
  ["Acme 시리즈 B 투자 유치", "news-funding"],
];

test("news headlines classify the same in every supported language", () => {
  for (const [title, want] of NEWS) {
    assert.equal(classify(title), want, `"${title}" should be ${want}, got ${classify(title)}`);
  }
});

test("GDELT funding filter accepts real funding headlines worldwide", () => {
  for (const t of [
    "Acme raises $40M Series B",
    "Acme lève 12 millions d'euros",
    "Acme schließt Finanzierungsrunde ab",
    "Acme capta 8 millones en una ronda de inversión",
    "Acmeが20億円を調達",
    "Acme, 시리즈 C 투자 유치",
    "Acme 完成 A 轮融资",
    "Acme raises ₹500 crore",
  ]) assert.equal(looksLikeFunding(t), true, `should match: ${t}`);
});

test("GDELT funding filter rejects non-funding headlines", () => {
  for (const t of [
    "Acme opens a new office in Berlin",
    "Acme appoints a new CTO",
    "Acme wins design award",
    "Acme ernennt neuen Geschäftsführer",
  ]) assert.equal(looksLikeFunding(t), false, `should NOT match: ${t}`);
});
