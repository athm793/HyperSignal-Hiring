// Webhook payload and CSV export must carry the SAME facts. The two are written in different files
// by different code paths, so they drift silently: a field added to one is simply absent from the
// other, and nothing fails — the export just quietly says less than the webhook, or vice versa.
//
// Measured drift when this was written, in BOTH directions:
//   webhook had evidence_rank + first_seen_at that the CSV did not
//   CSV had matched_by + reports_grouped that the webhook did not
//   and the webhook had no per-signal ID AT ALL, despite at-least-once delivery
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { db, dbListSignals, dbInsertSignal } from "./db.ts";

const SRC = (f: string) => readFileSync(join(import.meta.dirname, f), "utf8");

test("the signals CSV exports evidence_rank and first_seen", () => {
  const cols = /const cols = \[([^\]]*)\];/.exec(SRC("server.ts").split("/api/signals/export")[1] ?? "");
  assert.ok(cols, "could not find the signals export column list — this test is measuring nothing");
  const names = [...cols[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  for (const c of ["when", "first_seen", "company", "domain", "signal", "category", "evidence_rank",
                   "matched_by", "title", "detail", "url", "monitor", "reports_grouped"])
    assert.ok(names.includes(c), `signals CSV is missing the "${c}" column (has: ${names.join(", ")})`);
});

test("the signal webhook item carries a stable per-signal id", () => {
  // Delivery is at-least-once BY DESIGN: a batch is marked delivered only after the receiver returns
  // 2xx, so a crash in between re-sends it. `delivery_id` + `batch` identify the ENVELOPE, not the
  // signal — without a per-item id a receiver cannot tell a re-send from a new finding.
  const src = SRC("delivery.ts");
  assert.match(src, /\bsignal_id:\s*r\.id\b/, "webhook items must carry signal_id for a consumer to dedupe on");
  for (const f of ["signal_type", "signal_category", "evidence_rank", "observed_at", "first_seen_at", "company_domain"])
    assert.match(src, new RegExp(`\\b${f}:`), `webhook item lost the "${f}" field`);
});

test("dbListSignals returns evidenceRank on BOTH of its query paths", () => {
  // The function branches on f.collapse into two entirely separate SELECTs. Adding a column to one
  // gives callers a field that exists or is undefined depending on a setting they never asked about
  // — which is exactly what happened: the CSV would have exported rank 0 for every row.
  const id = `paritytest:${Math.floor(Number(process.hrtime.bigint() % 1000000n))}`;
  dbInsertSignal({ dedupKey: id, domain: "acme.test", company: "Acme", type: "warn-layoff",
    title: "Parity fixture", detail: null, url: null, client: "_paritytest", observedAt: null });
  try {
    for (const collapse of [false, true]) {
      const { items } = dbListSignals({ client: "_paritytest", limit: 5, offset: 0, collapse } as never);
      assert.ok(items.length > 0, `no rows back with collapse=${collapse}`);
      for (const s of items)
        assert.equal(typeof s.evidenceRank, "number", `evidenceRank missing with collapse=${collapse}`);
    }
  } finally {
    db.prepare("DELETE FROM signals WHERE client = '_paritytest'").run();
  }
});
