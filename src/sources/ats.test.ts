// verifyBoard — the gate that decides whether a discovered ATS board really belongs to a domain.
//
// Every case below is a REAL board this install discovered and probed live; the expectations are the
// verdicts checked against what those boards actually publish. An ATS slug is guessed from the domain
// name ("tcm.llc" → "tcm") and ATS tenants are a first-come global namespace, so without this gate a
// stranger's board gets fetched and every posting on it is stamped with the watched company's domain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyBoard } from "./ats.ts";
import type { RawJob } from "../types.ts";

const job = (company: string | null, url: string): RawJob => ({
  id: url, source: "ats:test:x", externalId: url, title: "Role", company,
  location: null, state: null, remote: false, url, postedAt: null, domain: null, raw: null, description: null,
});

test("verifyBoard accepts a board hosted on the company's own domain, whatever it calls itself", () => {
  // trlm.com's Greenhouse tenant is "trillium" and every posting is filed under "Open Roles", so no
  // name comparison can ever confirm it. The apply URLs are on www.trlm.com, and that is proof.
  assert.equal(verifyBoard("trlm.com", "trillium",
    [job("Open Roles", "https://www.trlm.com/apply/5178986007?gh_jid=5178986007")]), true);
});

test("verifyBoard accepts a multi-word company name against the spaceless domain stem", () => {
  // The first cut of this gate compared "1021 Creative" to "1021creative" verbatim and rejected 15
  // correct boards on the space alone.
  assert.equal(verifyBoard("1021creative.com", "1021creative",
    [job("1021 Creative", "https://job-boards.greenhouse.io/1021creative/jobs/1")]), true);
  assert.equal(verifyBoard("ginkgobioworks.com", "ginkgobioworks",
    [job("Ginkgo Bioworks Inc.", "https://job-boards.greenhouse.io/ginkgobioworks/jobs/1")]), true);
  assert.equal(verifyBoard("springfieldprep.org", "springfieldprep",
    [job("Springfield Prep Charter School", "https://job-boards.greenhouse.io/springfieldprep/jobs/1")]), true);
});

test("verifyBoard rejects a short slug that resolves to a stranger's board", () => {
  // The whole collision class, as found live. Each of these was being attributed to the watched domain.
  assert.equal(verifyBoard("us.com", "us",
    [job("itel - United States", "https://itelinternational.com/careers/?gh_jid=49")]), false);
  assert.equal(verifyBoard("abc.edu", "abc",
    [job("ThoughtWorks_new", "https://job-boards.greenhouse.io/abc/jobs/1")]), false);
  assert.equal(verifyBoard("ohio.edu", "ohio",
    [job("OH.io", "https://job-boards.greenhouse.io/ohio/jobs/4278005009")]), false);
});

test("verifyBoard rejects a short slug even when the board names nobody", () => {
  // Lever and Ashby return no company at all, so there is nothing to disconfirm — which is exactly
  // why a 3-letter tenant cannot be trusted on its own.
  assert.equal(verifyBoard("eli.edu", "eli", [job(null, "https://jobs.ashbyhq.com/eli/1")]), false);
  assert.equal(verifyBoard("cic.edu", "cic", [job(null, "https://jobs.lever.co/cic/1")]), false);
});

test("verifyBoard keeps a distinctive slug whose board is branded as a product", () => {
  // pingcap.com posts under "TiDB" — its own product. A name mismatch is deliberately NOT fatal:
  // killing these would lose more real postings than the collisions it would prevent. The mismatch is
  // logged instead. Same for an unnamed board on a long slug.
  assert.equal(verifyBoard("pingcap.com", "pingcap",
    [job("TiDB", "https://job-boards.greenhouse.io/pingcap/jobs/1")]), true);
  assert.equal(verifyBoard("heartworksvt.com", "heartworksvt",
    [job(null, "https://jobs.lever.co/heartworksvt/1")]), true);
});

test("verifyBoard refuses a domain it cannot normalize", () => {
  assert.equal(verifyBoard("", "anything", [job("Anything", "https://example.com/1")]), false);
});

// ── Which vendors a discovery run reports as actually contacted ───────────────────────────────
//
// Discovery runs two waves: the three US vendors, and the four non-US ones ONLY if the first wave
// found nothing. The caller records a negative marker for every vendor it is told was probed, so
// over-reporting writes "we checked and it wasn't there" about requests that were never sent.
//
// fetch is stubbed here rather than calling dbSaveAtsProbe directly, because the defect being pinned
// is in how `probed` is ACCUMULATED across the conditional second wave — a test that hands the list
// in by hand cannot see it. (One did not, and a mutation that under-reported the second wave passed.)
import { discoverAtsBoards } from "./ats.ts";

/** Serve every ATS endpoint a 404, except any host substring listed in `serve`. */
async function withStubbedAts<T>(serve: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(typeof input === "string" ? input : (input as Request).url);
    for (const [needle, body] of Object.entries(serve))
      if (url.includes(needle)) return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test("when nothing is found, BOTH waves ran and all seven vendors are reported as probed", async () => {
  const { boards, probed } = await withStubbedAts({}, () => discoverAtsBoards("nowhere-ats.example"));
  assert.equal(boards.length, 0);
  assert.deepEqual([...probed].sort(),
    ["ashby", "greenhouse", "lever", "personio", "recruitee", "smartrecruiters", "workable"],
    "every vendor was contacted, so every miss is a real, recordable negative");
});

test("when the first wave hits, ONLY the first wave is reported as probed", async () => {
  // A Greenhouse board whose apply URL is on the domain itself, so verifyBoard accepts it.
  const gh = { jobs: [{ id: 1, title: "Engineer", absolute_url: "https://boards.greenhouse.io/x/jobs/1", company_name: "Hitco", location: { name: "NY" } }] };
  const { boards, probed } = await withStubbedAts({ "boards-api.greenhouse.io": gh }, () => discoverAtsBoards("hitco.example"));
  assert.deepEqual(boards.map((b) => b.vendor), ["greenhouse"]);
  assert.deepEqual([...probed].sort(), ["ashby", "greenhouse", "lever"],
    "the EU wave never ran — naming it here would record four requests that were never sent");
  for (const v of ["workable", "personio", "recruitee", "smartrecruiters"])
    assert.equal(probed.includes(v as never), false, `${v} must not be reported as probed`);
});

test("a domain with no usable slug reports nothing probed", async () => {
  const { boards, probed } = await withStubbedAts({}, () => discoverAtsBoards(""));
  assert.deepEqual(boards, []);
  assert.deepEqual(probed, [], "no request was made, so no negative may be recorded");
});
