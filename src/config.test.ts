// migrateIfLegacy (via validateClient) — the legacy-config rewrite must not silently change WHAT a
// client is. It runs on every load, so anything it drops is dropped constantly and quietly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateClient, loadClients } from "./config.ts";
import { db } from "./db.ts";

// `search.remote` is one of the legacy markers, so this object takes the migration path.
const legacyWatchlist = {
  name: "acme watch",
  kind: "watchlist",
  search: { keywords: ["driver"], remote: "onsite", orgDomains: ["ups.com", "fedex.com"] },
  signals: ["velocity", "news"],
  signal_webhooks: { funding: "https://example.com/funding" },
  schedule: { mode: "interval", every: 6, unit: "hour" },
};

test("a legacy WATCHLIST stays a watchlist through migration", () => {
  // The failure this guards is not a crash. A watchlist gives every company a domain-scoped /org/
  // scan; a search fires a market-wide query per keyword. Dropping `kind` turns the first into the
  // second under the same name — it stops monitoring the accounts and starts crawling the whole job
  // market, silently.
  const c = validateClient(legacyWatchlist) as any;
  assert.equal(c.kind, "watchlist");
  assert.deepEqual(c.search.orgDomains, ["ups.com", "fedex.com"]);
});

test("a legacy config keeps its signals, signal_webhooks and schedule", () => {
  const c = validateClient(legacyWatchlist) as any;
  assert.deepEqual(c.signals, ["velocity", "news"]);
  assert.deepEqual(c.signal_webhooks, { funding: "https://example.com/funding" });
  assert.deepEqual(c.schedule, { mode: "interval", every: 6, unit: "hour" });
});

test("the migration still does its actual job", () => {
  const c = validateClient(legacyWatchlist) as any;
  assert.deepEqual(c.search.workplaceTypes, ["Onsite"], "remote:onsite maps to a workplace type");
  assert.equal("remote" in c.search, false, "the legacy key itself is gone");
});

test("a modern config passes through untouched", () => {
  const modern = {
    name: "acme search", kind: "search",
    search: { keywords: ["sdr"], workplaceTypes: ["Remote"] },
    signals: ["velocity"],
  };
  const c = validateClient(modern) as any;
  assert.equal(c.kind, "search");
  assert.deepEqual(c.signals, ["velocity"]);
  assert.deepEqual(c.search.workplaceTypes, ["Remote"]);
});

test("a watchlist with no domains to monitor is still rejected", () => {
  // The migration must not accidentally satisfy this by dropping `kind`.
  assert.throws(() => validateClient({ name: "empty watch", kind: "watchlist", search: { keywords: [], remote: "onsite" } }),
    /at least one domain/);
});

// ---------------------------------------------------------------------------------------------
// One unreadable client config must not take down every other client.
//
// loadClients() mapped straight over the rows, so a single unparseable config threw out of the
// whole function. Every caller is boot or reload, which made the blast radius total: the app would
// not start, and no client fetched, matched or delivered anything, because of one row.
// ---------------------------------------------------------------------------------------------

test("a corrupt client config is skipped, and the healthy ones still load", () => {
  const good = JSON.stringify({ name: "good-one", kind: "search", active: true, search: { keywords: ["driver"] } });
  db.prepare("INSERT OR REPLACE INTO clients (name, config) VALUES (?, ?)").run("good-one", good);
  db.prepare("INSERT OR REPLACE INTO clients (name, config) VALUES (?, ?)").run("broken-one", "{not json");

  const loaded = loadClients();
  const names = loaded.map((c) => c.name);
  assert.ok(names.includes("good-one"), `the healthy client must survive; got ${JSON.stringify(names)}`);
  assert.ok(!names.includes("broken-one"), "the unreadable one is skipped, not half-loaded");

  db.prepare("DELETE FROM clients WHERE name IN ('good-one','broken-one')").run();
});

test("a config that is valid JSON but the wrong shape is also survivable", () => {
  // migrateIfLegacy can throw on a shape it does not recognise; that is the same failure with a
  // different cause, and it must be contained the same way.
  db.prepare("INSERT OR REPLACE INTO clients (name, config) VALUES (?, ?)").run("weird-one", "12345");
  assert.doesNotThrow(() => loadClients());
  db.prepare("DELETE FROM clients WHERE name = 'weird-one'").run();
});
