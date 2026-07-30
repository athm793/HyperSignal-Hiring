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
import { discoverAtsBoards, fetchSmartRecruiters } from "./ats.ts";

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

/** Serve every ATS endpoint the given status/behaviour, except hosts listed in `serve` (200 JSON).
 *  `fail` lets one vendor's host throw or return a non-answer status. */
async function withAtsResponses<T>(
  serve: Record<string, unknown>, fail: Record<string, number | "throw">, fn: () => Promise<T>,
): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(typeof input === "string" ? input : (input as Request).url);
    for (const [needle, mode] of Object.entries(fail)) {
      if (!url.includes(needle)) continue;
      if (mode === "throw") throw new Error("The operation was aborted due to timeout");
      return new Response("nope", { status: mode });
    }
    for (const [needle, body] of Object.entries(serve))
      if (url.includes(needle)) return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

// A rate-limited or timed-out probe is NOT a company with no ATS. Every miss reported in `probed`
// gets written as a negative and cached for seven days (ATS_NEG_TTL_DAYS), so recording one from a
// request that never got an answer stops us re-asking for a week. Discovery fires a burst of
// concurrent probes per domain across every vendor, which is precisely the shape that earns a 429.
// Same defect edgar.ts had one layer up: a failed lookup is not a negative result.

test("a rate-limited vendor is not reported as probed, so no negative is cached", async () => {
  const { boards, probed } = await withAtsResponses({}, { "boards-api.greenhouse.io": 429 },
    () => discoverAtsBoards("ratelimited.example"));
  assert.equal(boards.length, 0);
  assert.equal(probed.includes("greenhouse" as never), false,
    "a 429 told us nothing — recording it as a miss would suppress re-probing for 7 days");
  assert.ok(probed.includes("lever" as never), "vendors that DID answer still record their negative");
});

test("a timed-out vendor is not reported as probed either", async () => {
  const { probed } = await withAtsResponses({}, { "api.ashbyhq.com": "throw" },
    () => discoverAtsBoards("timedout.example"));
  assert.equal(probed.includes("ashby" as never), false);
  assert.ok(probed.includes("greenhouse" as never));
});

test("a 5xx is a non-answer; a 404 is a real negative", async () => {
  const down = await withAtsResponses({}, { "api.lever.co": 503 }, () => discoverAtsBoards("leverdown.example"));
  assert.equal(down.probed.includes("lever" as never), false, "503 = the vendor is broken, not the board absent");

  // The control: with everything cleanly 404ing, all seven are real negatives. This is what proves
  // the guard is discriminating rather than just dropping vendors.
  const clean = await withAtsResponses({}, {}, () => discoverAtsBoards("cleanmiss.example"));
  assert.deepEqual([...clean.probed].sort(),
    ["ashby", "greenhouse", "lever", "personio", "recruitee", "smartrecruiters", "workable"]);
});

test("one slug timing out does not excuse a vendor that cleanly 404d the other", async () => {
  // acme-corp.example yields two candidate slugs ("acme-corp" and "acmecorp"). Only a vendor where
  // EVERY slug went unanswered is dropped — otherwise a single flaky request would suppress a
  // negative we genuinely established under the other name.
  const { probed } = await withAtsResponses({}, { "boards-api.greenhouse.io/v1/boards/acme-corp/": "throw" },
    () => discoverAtsBoards("acme-corp.example"));
  assert.ok(probed.includes("greenhouse" as never),
    "the second slug answered 404, so greenhouse's miss is still real");
});

// ---------------------------------------------------------------------------------------------
// SmartRecruiters job text.
//
// Found by measuring the stored table, not by reading the fetcher: every other ATS vendor sat at
// 100% description coverage and SmartRecruiters at 0 of 464. Its LIST response carries no jobAd key
// at all — the text is on /postings/<id> under jobAd.sections. matcher.ts folds the description into
// the keyword haystack, so every SmartRecruiters posting was matching on its title alone, and the
// webhook and CSV shipped an empty body.
// ---------------------------------------------------------------------------------------------

const SR_LIST = {
  content: [{
    id: "111", name: "Trade Compliance Coordinator",
    company: { name: "Expeditors", identifier: "Expeditors" },
    location: { city: "Seattle", region: "WA", country: "us" }, releasedDate: "2026-07-01T00:00:00.000Z",
  }],
};
const SR_DETAIL = {
  id: "111", name: "Trade Compliance Coordinator",
  jobAd: { sections: {
    jobDescription: { text: "<p>Summary: coordinate <b>customs</b> filings.</p>" },
    qualifications: { text: "<p>Bachelor's degree required.</p>" },
    additionalInformation: { text: "<p>52 hours training per year.</p>" },
    companyDescription: { text: "<p>Expeditors is a global logistics company.</p>" },
  } },
};

/** Serve the SmartRecruiters list and detail endpoints separately, counting detail hits. */
async function withSmartRecruiters<T>(fn: () => Promise<T>): Promise<{ result: T; detailCalls: number }> {
  const real = globalThis.fetch;
  let detailCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(typeof input === "string" ? input : (input as Request).url);
    if (/\/postings\/\d+/.test(url)) { detailCalls++; return Response.json(SR_DETAIL); }
    if (url.includes("/postings?")) return Response.json(SR_LIST);
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try { return { result: await fn(), detailCalls }; } finally { globalThis.fetch = real; }
}

test("a SmartRecruiters posting gets its job text from the detail endpoint", async () => {
  const { result, detailCalls } = await withSmartRecruiters(() => fetchSmartRecruiters("Expeditors", "expeditors.com", { maxPages: 1 }));
  assert.equal(result.length, 1);
  assert.equal(detailCalls, 1, "the list alone has no text, so the detail must be fetched");
  const d = result[0]!.description ?? "";
  assert.match(d, /coordinate customs filings/, "HTML is flattened to readable text");
  assert.match(d, /Bachelor's degree/, "qualifications are included too");
  assert.doesNotMatch(d, /<p>|<b>/, "no markup reaches the stored description");
});

test("the company boilerplate goes last, not first", async () => {
  // It is repeated verbatim on every posting. Leading with it would make the keyword haystack and
  // the webhook preview open with marketing copy instead of the actual role.
  const { result } = await withSmartRecruiters(() => fetchSmartRecruiters("Expeditors", null, { maxPages: 1 }));
  const d = result[0]!.description ?? "";
  assert.ok(d.indexOf("Summary") < d.indexOf("global logistics company"), d.slice(0, 80));
});

test("a discovery probe does NOT fetch descriptions", async () => {
  // Discovery only asks whether the board exists. Paying one request per posting for that would
  // make the EU wave's wall time explode, and every one of those jobs is thrown away.
  const { result, detailCalls } = await withSmartRecruiters(() => fetchSmartRecruiters("Expeditors", null, { existenceOnly: true }));
  assert.equal(result.length, 1, "the board is still detected");
  assert.equal(detailCalls, 0);
  assert.equal(result[0]!.description ?? null, null);
});

test("a failed detail fetch leaves that job's description null rather than failing the board", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(typeof input === "string" ? input : (input as Request).url);
    if (/\/postings\/\d+/.test(url)) return new Response("boom", { status: 500 });
    if (url.includes("/postings?")) return Response.json(SR_LIST);
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try {
    const jobs = await fetchSmartRecruiters("Expeditors", null, { maxPages: 1 });
    assert.equal(jobs.length, 1, "the posting itself still comes through");
    assert.equal(jobs[0]!.description ?? null, null);
  } finally { globalThis.fetch = real; }
});
