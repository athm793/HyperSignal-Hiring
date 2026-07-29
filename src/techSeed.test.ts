// Technology import — the merge path has to be able to CHANGE something.
import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "./db.ts";
import { importTechnologies, parseImport, parseTheirStackCsv } from "./techSeed.ts";

const read = (canonical: string) =>
  db.prepare("SELECT name, category, aliases, companies_count FROM technologies WHERE canonical = ?").get(canonical) as
    { name: string; category: string | null; aliases: string | null; companies_count: number } | undefined;

test("a merge import can ADD aliases to an existing technology", () => {
  // Aliases were missing from the ON CONFLICT update list, so this reported success and did nothing.
  // They are the point of re-importing: a distinctive alias is what lets "spring framework" resolve
  // to Spring, and the detector treats such an alias as unambiguous where the bare name is not.
  importTechnologies([{ name: "Zeta", category: "db", companies: 10 }], "merge");
  assert.equal(read("zeta")?.aliases, null);
  importTechnologies([{ name: "Zeta", aliases: ["Zeta DB", "ZetaSQL"] }], "merge");
  assert.deepEqual(JSON.parse(read("zeta")!.aliases!), ["Zeta DB", "ZetaSQL"]);
});

test("a merge import that omits aliases does not erase the ones already stored", () => {
  importTechnologies([{ name: "Zeta", category: "database" }], "merge");
  assert.deepEqual(JSON.parse(read("zeta")!.aliases!), ["Zeta DB", "ZetaSQL"], "kept");
  assert.equal(read("zeta")?.category, "database", "category still updates");
});

test("counts only ever rise, so a partial list cannot zero a popularity it never mentions", () => {
  assert.equal(read("zeta")?.companies_count, 10);
  importTechnologies([{ name: "Zeta", companies: 0 }], "merge");
  assert.equal(read("zeta")?.companies_count, 10);
  importTechnologies([{ name: "Zeta", companies: 99 }], "merge");
  assert.equal(read("zeta")?.companies_count, 99);
});

test("the TheirStack CSV reader handles quoted commas and k/M counts", () => {
  const rows = parseTheirStackCsv('Technology,Category,Companies,Jobs\n"Acme, Inc. Tools",Build,"1,234",6.2M\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "Acme, Inc. Tools");
  assert.equal(rows[0]!.companies, 1234);
  assert.equal(rows[0]!.jobs, 6_200_000);
});

test("the simple list format parses name, category and pipe-separated aliases", () => {
  const rows = parseImport("Redis,cache,KeyDB|Valkey\nNginx,server\n");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0]!.aliases, ["KeyDB", "Valkey"]);
  assert.equal(rows[1]!.category, "server");
});
