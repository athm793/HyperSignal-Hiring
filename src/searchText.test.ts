// The search box, a monitor's "matches words" rule and the browser's copy must read the same words the
// same way: a rule that means one thing when saved and another when tried out cannot be trusted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db, upsertJob, dbAdminJobs, countMatches } from "./db.ts";
import { searchHit, searchSql } from "./searchText.ts";

const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const src = app.slice(app.indexOf("function searchHit("), app.indexOf("function evalQueryTree("));
const browserHit = new Function(src + "; return searchHit;")() as typeof searchHit;

const TEXTS: Record<string, string> = {
  ae: "Account Executive, Sales", eng: "Senior Software Engineer", intern: "Engineer Intern",
  mkt: "Marketing Manager", front: "Front-end Developer (Node.js)", cafe: "Café Supervisor",
};
const CASES: Array<[string, string[]]> = [
  ["sales OR marketing", ["ae", "mkt"]],
  ["engineer NOT intern", ["eng"]],
  ["engineer AND NOT intern", ["eng"]],
  ["engineers", ["eng", "intern"]],
  ["NOT engineer", ["ae", "mkt", "front", "cafe"]],
  ["account executive", ["ae"]],
  ["executive account", ["ae"]],
  ['"executive account"', []],
  ['"software engineer" OR marketing', ["eng", "mkt"]],
  ["sales OR OR AND marketing", ["ae", "mkt"]],
  ["OR sales AND", ["ae"]],
  ["develop*", ["front"]],
  ["front-end", ["front"]],
  ["node.js", ["front"]],
  ["cafe", ["cafe"]],
  ["eer", []],
  ["&&& ---", []],
  ["", []],
];

test("the index, the rule and the browser agree on every kind of search", () => {
  for (const [id, title] of Object.entries(TEXTS))
    upsertJob({ id: `st-${id}`, source: "ats:x", externalId: id, title, company: null, location: null, state: null, remote: false,
      url: `https://e.example/${id}`, postedAt: null, raw: null });
  for (const [q, want] of CASES) {
    const params: string[] = [];
    const sql = searchSql(q, "title", params);
    const indexed = sql ? (db.prepare(`SELECT j.id FROM raw_jobs j WHERE j.id LIKE 'st-%' AND ${sql}`).all(...params) as { id: string }[]).map((r) => r.id.slice(3)).sort() : [];
    const pick = (hit: typeof searchHit) => Object.keys(TEXTS).filter((k) => hit(TEXTS[k], q)).sort();
    assert.deepEqual(indexed, [...want].sort(), `index: ${q}`);
    assert.deepEqual(pick(searchHit), [...want].sort(), `rule: ${q}`);
    assert.deepEqual(pick(browserHit), [...want].sort(), `browser: ${q}`);
  }
});

test("a search of nothing but symbols finds nothing, not everything", () => {
  assert.equal(dbAdminJobs({ q: "&&&", fuzzy: true, limit: 5, offset: 0 }).length, 0);
  assert.equal(countMatches({ q: "&&&", fuzzy: true }), 0);
});
