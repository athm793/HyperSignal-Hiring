// One free governor for ALL hiring.cafe access (search, /org/ scans, account checks, JD enrichment).
//
// HTTP-FIRST with a browser FALLBACK, both from your own residential IP (no proxies, no paid scraper):
//   • HTTP lane  — lightweight fetch (transports.fetchViaHttp). Its concurrency self-tunes via AIMD (the
//                  TCP congestion idea): additive-increase while hiring.cafe is happy, multiplicative-
//                  decrease + a short global cooldown when it challenges us. Because HTTP is so light,
//                  the ceiling can be much higher than the browser's (HC_HTTP_CONCURRENCY).
//   • Browser lane — fingerprinted Playwright (transports.fetchViaBrowser), a small fixed pool
//                  (HC_MAX_CONCURRENCY, ~6). Used only when an HTTP request is challenged/fails.
//
// hcFetchHtml(url) is the single entry point every scraper calls; it returns the page HTML. The honest
// ceiling is what one IP tolerates — AIMD discovers it; the browser fallback keeps a challenged request
// from failing outright. Set HC_TRANSPORT=browser to force the old browser-only behavior, or =http to
// disable the fallback.
import { fetchViaHttp, fetchViaBrowser } from "./transports.ts";
import { Semaphore, sleep } from "./browser.ts";

const HTTP_MAX = Math.max(1, Number(process.env.HC_HTTP_CONCURRENCY ?? 24)); // HTTP ceiling when healthy
const HTTP_MIN = 1;
const BROWSER_MAX = Math.max(1, Number(process.env.HC_MAX_CONCURRENCY ?? 6)); // conservative fallback pool
const COOLDOWN_MS = Math.max(0, Number(process.env.HC_COOLDOWN_MS ?? 15000)); // global pause after a block
const RAMP_AFTER = Math.max(1, Number(process.env.HC_RAMP_AFTER ?? 12));      // +1 HTTP concurrency per N clean
const TRANSPORT = (process.env.HC_TRANSPORT ?? "").toLowerCase();             // "", "http", or "browser"
const HTTP_OFF = TRANSPORT === "browser";
const BROWSER_OFF = TRANSPORT === "http";

const isBlock = (e: unknown) => /block/i.test(String((e as Error)?.message ?? e));

// ── HTTP lane: adaptive (AIMD), waiter-queue based (no busy-poll) ──
let limit = HTTP_MAX, inflight = 0, okStreak = 0, cooldownUntil = 0;
const waiters: Array<() => void> = [];
function admit(): void { while (waiters.length && Date.now() >= cooldownUntil && inflight < limit) { inflight++; waiters.shift()!(); } }
// Three outcomes, three AIMD effects: "ok" ramps, "block" halves + cools down, "fail" (timeout /
// DNS / connection reset — trouble, but not a challenge) is NEUTRAL: it must not ramp concurrency
// (an outage where every request times out would otherwise score as a clean streak and push the lane
// toward HTTP_MAX at the worst possible moment), and it shouldn't halve either (a flaky request
// isn't hiring.cafe telling us to back off).
type LaneResult = "ok" | "block" | "fail";
function onResult(r: LaneResult): void {
  if (r === "block") {
    limit = Math.max(HTTP_MIN, Math.floor(limit / 2));
    cooldownUntil = Date.now() + COOLDOWN_MS;
    okStreak = 0;
    console.warn(`[hcgate] hiring.cafe block → HTTP concurrency=${limit}, cooldown=${COOLDOWN_MS}ms (falling back to browser)`);
    if (COOLDOWN_MS) setTimeout(admit, COOLDOWN_MS + 10);
  } else if (r === "fail") { okStreak = 0; }
  else if (limit < HTTP_MAX && ++okStreak >= RAMP_AFTER) { limit++; okStreak = 0; }
}
function acquireHttp(): Promise<void> {
  if (Date.now() >= cooldownUntil && inflight < limit) { inflight++; return Promise.resolve(); }
  return new Promise<void>((res) => waiters.push(res));
}
function releaseHttp(r: LaneResult): void { inflight--; onResult(r); admit(); }

// ── browser lane: small fixed pool (the fallback) ──
const browserLane = new Semaphore(BROWSER_MAX);

/** Fetch a hiring.cafe URL's HTML: HTTP-first under the adaptive gate, falling back to the fingerprinted
 *  browser on a block/failure. Throws only if BOTH lanes fail (or the active single lane fails). */
export async function hcFetchHtml(url: string): Promise<string> {
  if (!HTTP_OFF) {
    await acquireHttp();
    if (COOLDOWN_MS) await sleep(Math.random() * 120); // micro-jitter so co-admitted requests don't fire in lockstep
    try {
      const html = await fetchViaHttp(url);
      releaseHttp("ok"); // clean → AIMD ramps
      return html;
    } catch (e) {
      releaseHttp(isBlock(e) ? "block" : "fail"); // block → back off + cooldown; timeout/network → neutral
      if (BROWSER_OFF) throw e; // http-only mode: no fallback
      // fall through to the browser fallback
    }
  }
  return browserLane.run(() => fetchViaBrowser(url));
}

/** Wait out any active global cooldown WITHOUT taking a slot — for caller-managed retry loops. */
export async function hcCooldownWait(): Promise<void> {
  while (Date.now() < cooldownUntil) await sleep(Math.min(cooldownUntil - Date.now(), 500));
}

/** Current gate state (for logging/diagnostics). */
export function hcGateStats(): { httpLimit: number; httpInflight: number; waiting: number; cooldownMs: number; browserMax: number } {
  return { httpLimit: limit, httpInflight: inflight, waiting: waiters.length, cooldownMs: Math.max(0, cooldownUntil - Date.now()), browserMax: BROWSER_MAX };
}
