// Which App Store result counts as THIS company's app.
//
// Ownership is a property of the SELLER, not of the app's title — anyone may call an app anything.
// The old test accepted a result on any of three arms (seller contains company, company contains
// seller, app name starts with company), none word-bounded and none with a length floor. Of the 14
// app-stale signals on the live feed, 10 were about an unrelated app.
//
// Every seller string below is the REAL sellerName the iTunes Search API returned for that company,
// captured while investigating. The selection rule is reproduced here rather than exported, because
// what needs pinning is the DECISION, and the fetch around it is not worth a network fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickCompanyApp, type StoreApp } from "./appPresence.ts";

// The REAL function, imported. An earlier version of this file re-implemented the rule instead, and
// replacing the matcher in the source with  left every test green.
type App = StoreApp;
const pick = (company: string, results: App[]): App | undefined => pickCompanyApp(company, results);

test("an app published by someone else is not this company's app", () => {
  // All five were live signals. The publisher gives each one away.
  assert.equal(pick("Airgroup", [{ trackName: "Airgroup: All In One Gym", sellerName: "HOTSOFT TECHNOLOGY" }]), undefined,
    "a freight forwarder does not publish a gym app");
  assert.equal(pick("Fcbf", [{ trackName: "FCBF Church", sellerName: "CHRISTIAN FREEDOM BIBLE FELLOWSHIP" }]), undefined,
    "the app NAME starting with the company is not evidence — the old rule's third arm");
  assert.equal(pick("Compass Forwarding Co. Inc", [{ trackName: "Compass & Altimeter", sellerName: "明力 王" }]), undefined,
    "published by an individual, and 'Compass Forwarding' is not a prefix of anything here");
  assert.equal(pick("Counselor", [{ trackName: "ASCA School Counselor", sellerName: "American School Counselor Association" }]), undefined,
    "a prefix must start the name — 'counselor' appears at the END of the seller");
  assert.equal(pick("EgeTrans", [{ trackName: "Egetrans Yolcu", sellerName: "Kursat Celik" }]), undefined);
});

test("an app published by the company IS the company's app", () => {
  assert.deepEqual(pick("Alpi USA", [{ trackName: "ALPI Tracker", sellerName: "Alpi USA, Inc." }])?.trackName, "ALPI Tracker");
  assert.deepEqual(pick("R+L Carriers", [{ trackName: "R+L Carriers", sellerName: "R&L Carriers, Inc" }])?.trackName, "R+L Carriers");
});

test("the CLOSEST seller wins, not the first one that matches", () => {
  // Both sellers legitimately entity-match, and the API returns the less specific one first. Taking
  // the first attributed MAKIRA to the wrong NTT DATA entity.
  const results: App[] = [
    { trackName: "NTT DATA Services Events", sellerName: "NTT DATA Inc" },
    { trackName: "MAKIRA", sellerName: "NTT DATA Business Solutions AG" },
  ];
  assert.equal(pick("NTT DATA Business Solutions", results)?.trackName, "MAKIRA");
});

test("no candidate at all yields nothing rather than the top search result", () => {
  assert.equal(pick("NTT DATA Business Solutions", [{ trackName: "MAKIRA", sellerName: "Unrelated Studio" }]), undefined);
  assert.equal(pick("Acme Logistics", []), undefined);
});
