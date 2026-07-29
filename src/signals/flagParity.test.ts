// A UI label for a chip that can never render is a promise the engine cannot keep.
//
// signals/index.ts writes a current-state flag only `if (out.flag)`. A producer that never returns
// one therefore never gets a row in domain_flags, so its chip in the Companies "Why now" column and
// in the current-signals fallback feed is permanently blank — while web/app.js's PRODUCER_LABELS
// advertises it. Nothing errors; the column is just quietly emptier than it should be.
//
// This was found FOUR times before it was worth automating: techStack (912 domains with a baseline,
// 0 flags), then dns (1,018/0), subdomains (273/0) and news (953/0) in a single sweep. Reading each
// producer and remembering to check is exactly the process that missed it three times, so the
// invariant is a set difference computed here instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, ".");
const APP_JS = join(import.meta.dirname, "..", "..", "web", "app.js");

/** producer key -> its source text, for every registered producer file. */
function producerSources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(DIR)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "types.ts" || f === "index.ts") continue;
    const src = readFileSync(join(DIR, f), "utf8");
    // The producer's own `key:` field, not a key inside a taxonomy table — take the one that sits in
    // an exported SignalProducer literal, which in every file is the first `key: "..."` after the
    // `: SignalProducer = {` opener.
    const m = /:\s*SignalProducer\s*=\s*\{[\s\S]{0,200}?key:\s*"([a-z]+)"/.exec(src);
    if (m) out.set(m[1]!, src);
  }
  return out;
}

/** Does this producer hand a current-state flag back to the runner?
 *
 *  TWO shapes, and the first draft of this test knew only one. Matching just an inline `flag: {`
 *  accused atsSwitch and appPresence, which build `const flag = …` and return it by shorthand — and
 *  the live data proves them innocent: they hold 1,324 and 396 flag rows respectively. A checklist
 *  that reports healthy code as broken is worse than no checklist, because the next person learns to
 *  ignore it. Verify the instrument against known-good cases before trusting what it accuses. */
function returnsAFlag(src: string): boolean {
  // The \b is load-bearing. Without it "xflag: {" matches, which is precisely the string a mutation
  // test produces — so the guard silently could not detect its own removal and reported healthy.
  // Caught only by mutating a real producer and noticing the suite stayed green.
  if (/\bflag:\s*\{/.test(src)) return true;                     // return { …, flag: { hit, summary } }
  return /return\s*\{[^{}]*\bflag\b[^{}]*\}/.test(src);          // const flag = …; return { …, flag }
}

/** The chip labels the dashboard advertises. */
function labelledKeys(): string[] {
  const app = readFileSync(APP_JS, "utf8");
  const m = /const PRODUCER_LABELS = \{([\s\S]*?)\};/.exec(app);
  assert.ok(m, "PRODUCER_LABELS not found in web/app.js — this test is measuring the wrong thing");
  return [...m[1]!.matchAll(/(\w+)\s*:/g)].map((x) => x[1]!);
}

test("the producer files parse into a key -> source map", () => {
  // Guard the instrument before trusting it: a regex that matched nothing would make every
  // assertion below vacuously pass, which is how a broken test looks exactly like a clean codebase.
  const srcs = producerSources();
  assert.ok(srcs.size >= 10, `expected 10+ producers, found ${srcs.size}: ${[...srcs.keys()].join(", ")}`);
  for (const k of ["dns", "news", "subdomains", "tech", "ats", "velocity"]) assert.ok(srcs.has(k), `missing ${k}`);
  assert.ok(labelledKeys().length >= 10, "PRODUCER_LABELS parsed as near-empty");
});

test("every producer the UI advertises a chip for actually returns a flag", () => {
  const srcs = producerSources();
  const offenders: string[] = [];
  for (const key of labelledKeys()) {
    const src = srcs.get(key);
    if (!src) continue;                                  // a label with no producer is a separate check below
    if (returnsAFlag(src)) continue;
    // Explicit, documented opt-out. launches ("ph") is a one-day-window EVENT, not a lasting state,
    // so a flag would be meaningless — it says so in the file. A waiver has to be written down.
    if (/No current-state flag/.test(src)) continue;
    offenders.push(key);
  }
  assert.deepEqual(offenders, [],
    `these producers are advertised in PRODUCER_LABELS but never return a flag, so their chip can never render: ${offenders.join(", ")}`);
});

test("every advertised label maps to a producer that exists", () => {
  // The other direction of the set difference: a label for a producer that was renamed or removed
  // renders nothing and hides the fact that the data is gone.
  const srcs = producerSources();
  const unknown = labelledKeys().filter((k) => !srcs.has(k));
  assert.deepEqual(unknown, [], `PRODUCER_LABELS names producers that do not exist: ${unknown.join(", ")}`);
});
