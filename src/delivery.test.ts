// Behaviour tests for webhook delivery.
//
// Everything in this file leaves the machine and lands in a customer's system, and until now none of
// it was exercised: channelParity.test.ts reads delivery.ts as TEXT and regexes it, which proves a
// string is present and nothing about what the code does.
//
// Two things are worth pinning. Routing decides WHOSE endpoint a signal reaches — send it to the
// wrong one and a client sees another client's funding alerts. And toSignal decides what a CRM
// records as fact, where an invented currency or an asserted "yearly" on an hourly wage is a wrong
// number in a field nobody re-checks.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSignalRoute, toSignal } from "./delivery.ts";

const FAMILY = "https://hook.test/funding-family";
const EXACT = "https://hook.test/exact-type";
const CATEGORY = "https://hook.test/category";
const DEFAULT = "https://hook.test/default";

test("routing prefers the legacy family, so an old config never silently reroutes", () => {
  // The whole point of the order: categories were added later. A client who had routed "funding"
  // must keep getting funding there even though the signal now also carries a category.
  assert.equal(resolveSignalRoute("funding-form-d",
    { funding: FAMILY, "funding-form-d": EXACT }, DEFAULT), FAMILY);
});

test("an exact type beats the category", () => {
  assert.equal(resolveSignalRoute("funding-form-d", { "funding-form-d": EXACT }, DEFAULT), EXACT);
});

test("the category is used when nothing more specific matches", () => {
  assert.equal(resolveSignalRoute("news-funding", { funding: CATEGORY }, DEFAULT), CATEGORY);
});

test("the client default is the last resort, and no sink means dashboard-only", () => {
  assert.equal(resolveSignalRoute("warn-layoff", {}, DEFAULT), DEFAULT);
  assert.equal(resolveSignalRoute("warn-layoff", {}, ""), "",
    "no route and no default is not an error — the signal is dashboard-only");
  assert.equal(resolveSignalRoute("warn-layoff", {}, "   "), "", "whitespace is not a webhook");
});

test("a route key inherited from Object.prototype is not a webhook", () => {
  // `routes` is parsed from the client's YAML. Without an own-property check, a lookup that misses
  // finds Object.prototype.constructor / .toString instead, and String(fn).trim() yields the
  // function's SOURCE TEXT as the target URL — every signal in the batch then fails to deliver.
  const routes = {} as Record<string, string>;
  assert.equal(resolveSignalRoute("constructor", routes, DEFAULT), DEFAULT);
  assert.equal(resolveSignalRoute("toString", routes, DEFAULT), DEFAULT);
  assert.equal(resolveSignalRoute("valueOf", routes, ""), "");
});

test("an explicitly blank route means dashboard-only, not 'fall through to the default'", () => {
  // Setting a family to "" is how you mute it. `??` (not `||`) is what makes that work — with `||`
  // the empty string would fall through and the muted family would go to the default hook anyway.
  assert.equal(resolveSignalRoute("funding-form-d", { funding: "" }, DEFAULT), "");
});

// ---------------------------------------------------------------------------------------------
// toSignal — what a CRM stores as fact.
// ---------------------------------------------------------------------------------------------

const row = (raw: Record<string, unknown>) => toSignal({
  id: 1, title: "Driver", company: "Acme", domain: "acme.com", location: "TX", state: "TX",
  remote: 0, status: "open", url: "https://acme.com/j/1", source: "hcorg",
  posted_at: "2026-07-01T00:00:00.000Z", seen_at: "2026-07-02 10:00:00", matched_at: null,
  matchReason: "corporate · org", raw: JSON.stringify(raw),
});

test("a figure too small to be an annual salary does not claim to be one", () => {
  // 27 USD is an hourly wage; 24 INR is lakhs per annum. The app cannot tell which, so it reports
  // the figure and leaves the period unknown rather than telling a CRM a driver earns $27 a year.
  assert.equal(row({ comp_min: 27, comp_max: 27, currency: "USD" }).compensation!.period, null);
  assert.equal(row({ comp_min: 24, comp_max: 30, currency: "INR" }).compensation!.period, null);
  assert.equal(row({ comp_min: 27, comp_max: 27, currency: "USD" }).compensation!.max, 27,
    "the figure itself is still reported — only the period is withheld");
});

test("a plausible annual figure is still labelled yearly", () => {
  const c = row({ comp_min: 90000, comp_max: 120000, currency: "USD" }).compensation!;
  assert.equal(c.period, "yearly");
  assert.equal(c.max, 120000);
  // The floor is on the headline (max, else min), not on both ends.
  assert.equal(row({ comp_min: 0, comp_max: 55000, currency: "USD" }).compensation!.period, "yearly");
});

test("a currency the source never stated is never invented", () => {
  // A defaulted "USD" writes a wrong number into a CRM and nobody catches it.
  assert.equal(row({ comp_min: 50000, comp_max: 60000 }).compensation!.currency, null);
  assert.equal(row({ comp_min: 50000, comp_max: 60000, currency: "   " }).compensation!.currency, null);
  assert.equal(row({ comp_min: 50000, comp_max: 60000, currency: " eur " }).compensation!.currency, "eur");
});

test("no compensation at all is null, not a zeroed object", () => {
  assert.equal(row({}).compensation, null);
  // But a single-sided range is real data and must survive.
  assert.deepEqual(row({ comp_max: 120000, currency: "USD" }).compensation,
    { min: null, max: 120000, currency: "USD", period: "yearly" });
});

test("a row whose raw blob is unparseable still produces a valid payload", () => {
  // raw comes from a scraper. A truncated or non-JSON blob must degrade to "no enrichment", never
  // throw mid-batch and abort a delivery that had already partially succeeded.
  const s = toSignal({ id: 9, title: "T", company: "C", url: "u", raw: "{not json", seen_at: null });
  assert.equal(s.compensation, null);
  assert.equal(s.seniority, null);
  assert.equal(s.title, "T");
  assert.equal(s.status, "open", "status falls back to open rather than undefined");
});

test("dates are emitted as ISO instants, whatever SQLite handed us", () => {
  const s = row({});
  assert.match(String(s.first_seen_at), /^\d{4}-\d{2}-\d{2}T.*Z$/,
    "SQLite's 'YYYY-MM-DD HH:MM:SS' must not reach a consumer as-is");
  assert.equal(s.posted_at, "2026-07-01T00:00:00.000Z");
  assert.equal(s.matched_at, null, "a null date stays null — never coerced to the epoch");
});
