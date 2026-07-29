// buildFetchTimers turns a client's schedule into concrete timers. The COUNT is the whole contract:
// zero timers means an active client silently never fetches again, and there is no other way to
// observe that without waiting for wall-clock time. Every assertion here is about how many timers
// a config produces, and whether a bad config fails LOUDLY rather than quietly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFetchTimers } from "./scheduler.ts";
import type { ClientConfig } from "./types.ts";

const cfg = (extra: Partial<ClientConfig>): ClientConfig =>
  ({ name: "sched-test", active: true, kind: "search", search: { keywords: ["x"] }, ...extra } as ClientConfig);

/** Build, count, and ALWAYS stop — a leaked cron task keeps the test process alive. */
function count(client: ClientConfig): number {
  const timers = buildFetchTimers(client, () => {});
  try { return timers.length; } finally { for (const t of timers) t.stop(); }
}

test("an unset schedule falls back to the hourly default", () => {
  assert.equal(count(cfg({})), 1);
});

test("an INVALID refreshCron produces no timer — a typo must not silently become hourly", () => {
  // The dangerous version of this bug is the opposite: collapsing a typo onto the hourly default
  // schedules a scrape every hour that nobody asked for. Fail closed.
  assert.equal(count(cfg({ refreshCron: "not a cron" })), 0);
  assert.equal(count(cfg({ refreshCron: "*/15 * * * *" })), 1, "a valid one still works");
});

test("recurring builds one timer per valid time and drops the invalid ones", () => {
  assert.equal(count(cfg({ schedule: { mode: "recurring", times: ["09:00", "17:30"] } as never })), 2);
  assert.equal(count(cfg({ schedule: { mode: "recurring", times: ["09:00", "99:99"] } as never })), 1,
    "one good time, one nonsense time");
  // Every time unusable => NO schedule at all. This is the case that used to pass in silence.
  assert.equal(count(cfg({ schedule: { mode: "recurring", times: ["99:99", "25:00"] } as never })), 0);
});

test("recurring day filters do not change the timer count", () => {
  for (const days of [{ days: "weekdays" }, { days: "weekends" }, { daysOfWeek: [1, 3, 5] }, { daysOfMonth: [1, 15] }])
    assert.equal(count(cfg({ schedule: { mode: "recurring", times: ["09:00"], ...days } as never })), 1,
      `one time + ${JSON.stringify(days)} is still one timer`);
});

test("interval mode produces exactly one timer, whatever the unit", () => {
  for (const unit of ["minute", "hour", "day"])
    assert.equal(count(cfg({ schedule: { mode: "interval", every: 2, unit } as never })), 1, unit);
  // Past the ~24.8-day setTimeout ceiling, where a naive delay overflows to a 1ms timer that fires
  // continuously. It must still be ONE timer, chained internally.
  assert.equal(count(cfg({ schedule: { mode: "interval", every: 30, unit: "day" } as never })), 1);
});

test("a one-off in the future arms; one in the past does NOT fire late", () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  assert.equal(count(cfg({ schedule: { mode: "once", at: future } as never })), 1);
  assert.equal(count(cfg({ schedule: { mode: "once", at: "2020-01-01T00:00:00Z" } as never })), 0,
    "a stale one-off must be skipped, not fired the moment the app starts");
  assert.equal(count(cfg({ schedule: { mode: "once", at: "not a date" } as never })), 0);
});

test("cron passthrough validates", () => {
  assert.equal(count(cfg({ schedule: { mode: "cron", expr: "0 */4 * * *" } as never })), 1);
  assert.equal(count(cfg({ schedule: { mode: "cron", expr: "every 4 hours please" } as never })), 0);
});
