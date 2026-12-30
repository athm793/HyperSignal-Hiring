// One governor for ALL hiring.cafe access (search, /org/ scans, account checks, JD enrichment).
//
// HTTP-FIRST with a browser FALLBACK:
//   • HTTP lanes   — lightweight fetch (transports.fetchViaHttp). Each lane's concurrency self-tunes via
//                    AIMD (the TCP congestion idea): additive increase while hiring.cafe is happy,
//                    multiplicative decrease + a short cooldown when it challenges us.
//   • Browser lane — fingerprinted Playwright (transports.fetchViaBrowser), a small fixed pool
//                    (HC_MAX_CONCURRENCY, ~6). Used only when an HTTP request is challenged or fails.
//
// ONE LANE PER ADDRESS. What hiring.cafe tolerates, it tolerates per IP, so that is what each lane
// measures. Without proxies there is a single lane, your own connection. With proxies on there is one
// per proxy, and a proxy that gets refused slows down alone while the others carry on.
//
// hcFetchHtml(url) is the single entry point every scraper calls; it returns the page HTML. Set
// HC_TRANSPORT=browser to force browser-only, or =http to disable the fallback.
import { fetchViaHttp, fetchViaBrowser } from "./transports.ts";
import { Semaphore, sleep } from "./browser.ts";
import { allExits, proxiesOn, proxyConfig, onPoolChange, scaleWithPool, maxPoolConcurrency, poolInflight, perExit, setPoolSpeed, hold, release, nextTicket, poolQueued, onGateTurn, serveWaiting, SHORT_OUTAGE_MS, NoProxyError, type Exit } from "../proxy.ts";
import { envNum } from "../envNum.ts";
import { stopCheck } from "../fetchContext.ts";

const HTTP_MAX = envNum("HC_HTTP_CONCURRENCY", 24, 1); // HTTP ceiling when healthy (base, scaled by profile)
const HTTP_MIN = 1;
const BROWSER_MAX = envNum("HC_MAX_CONCURRENCY", 6, 1); // conservative fallback pool
const COOLDOWN_MS = envNum("HC_COOLDOWN_MS", 15000);        // a lane's pause after a block (base)
const RAMP_AFTER = envNum("HC_RAMP_AFTER", 12, 1);      // +1 HTTP concurrency per N clean (base)
const TRANSPORT = (process.env.HC_TRANSPORT ?? "").toLowerCase();             // "", "http", or "browser"
const HTTP_OFF = TRANSPORT === "browser";
const BROWSER_OFF = TRANSPORT === "http";

// ── Speed profile ("speed dial" in Settings): one knob scaling the whole free pipeline. The env vars
// above stay the BASE values; the profile multiplies them. AIMD still governs — aggressive just raises
// the ceiling and shortens pacing, it never disables backoff.
export type GateProfile = "gentle" | "normal" | "aggressive";
interface ProfileCfg { maxMul: number; rampMul: number; coolMul: number; wave: number; jitterMin: number; jitterMax: number; desc: number }
const PROFILE_CFG: Record<GateProfile, ProfileCfg> = {
  gentle:     { maxMul: 0.5, rampMul: 2.0, coolMul: 1.5, wave: 2, jitterMin: 500, jitterMax: 1000, desc: 4 },
  normal:     { maxMul: 1.0, rampMul: 1.0, coolMul: 1.0, wave: 4, jitterMin: 250, jitterMax: 600,  desc: 8 },
  aggressive: { maxMul: 2.0, rampMul: 0.5, coolMul: 0.75, wave: 6, jitterMin: 100, jitterMax: 300, desc: 12 },
};
let profile: GateProfile = "normal";
const cfg = () => PROFILE_CFG[profile];
/** One lane's ceiling: HC_HTTP_CONCURRENCY for your own connection, the "at once per proxy" setting for a proxy. */
const capMax = (exit: Exit | null) => exit ? perExit() : Math.max(HTTP_MIN, Math.round(HTTP_MAX * cfg().maxMul));
const rampAfter = () => Math.max(1, Math.round(RAMP_AFTER * cfg().rampMul));
const cooldownMs = () => Math.round(COOLDOWN_MS * cfg().coolMul);
export function setGateProfile(p: GateProfile): void {
  if (!PROFILE_CFG[p] || p === profile) return;
  profile = p;
  setPoolSpeed(cfg().maxMul);
  for (const l of lanes) l.limit = Math.min(Math.max(l.limit, HTTP_MIN), capMax(l.exit)); // clamp into the new ceiling
  console.log(`[hcgate] speed profile → ${p} (HTTP ceiling ${totals().ceiling}, wave ${cfg().wave}, JD concurrency ${cfg().desc})`);
  serveWaiting(); // a raised ceiling may free queued waiters immediately
}
export const gateProfile = (): GateProfile => profile;
/** Pages fetched concurrently per wave by the scrapers (search pagination without a known total).
 *  While every lane is cooling down or heavily backed off (requests flowing through the slow browser
 *  lane), waves shrink to 2 — firing 4-6 pages at a struggling site just queues 25s browser stalls. */
export const gateWave = (): number => {
  const now = Date.now();
  const healthy = lanes.some((l) => !laneDown(l, now) && !coolLeft(l, now) && l.limit > 2);
  return healthy || proxiesOn() ? scaleWithPool(cfg().wave, 12) : Math.min(cfg().wave, 2);
};
/** Inter-wave jitter range (ms) — the only sleep left in pagination; the gate does the real pacing. */
export const gateWaveJitter = (): [number, number] => [cfg().jitterMin, cfg().jitterMax];
/** Concurrency for full-JD detail scrapes (ingest + account checks). Env override wins. */
export const gateDescConcurrency = (): number =>
  process.env.FETCH_DESC_CONCURRENCY ? envNum("FETCH_DESC_CONCURRENCY", cfg().desc, 1) : scaleWithPool(cfg().desc, 64);

const isBlock = (e: unknown) => /block/i.test(String((e as Error)?.message ?? e));

// ── HTTP lanes: adaptive (AIMD), waiter-queue based (no busy-poll) ──
interface Lane { exit: Exit | null; limit: number; inflight: number; okStreak: number; cooldownUntil: number; cutAt: number; cuts: number }
const makeLane = (exit: Exit | null): Lane => ({ exit, limit: capMax(exit), inflight: 0, okStreak: 0, cooldownUntil: 0, cutAt: 0, cuts: 0 });
const ownLane = makeLane(null);
let lanes: Lane[] = [ownLane];
/** Your own connection counts as down while proxies are on and any of them works: it is only the
 *  allowed last resort. */
const laneDown = (l: Lane, now = Date.now()) => l.exit ? l.exit.isDown(now) : proxiesOn() && allExits().some((e) => !e.isDown(now));

/** How long this lane still has to rest. Longer than any pause we set means the computer's clock was put
 *  back meanwhile; waiting that out could take hours. */
const coolLeft = (l: Lane, now = Date.now()) => { const left = l.cooldownUntil - now; return left > 0 && left <= COOLDOWN_MS * 1.5 + 1 ? left : 0; };

/** Match the lanes to the pool, keeping what each one has already learned. */
function syncLanes(): void {
  if (!proxiesOn()) lanes = [ownLane];
  else {
    const known = new Map(lanes.map((l) => [l.exit, l]));
    lanes = allExits().map((e) => known.get(e) ?? makeLane(e));
    for (const l of lanes) l.limit = Math.min(l.limit, capMax(l.exit));
    if (proxyConfig().fallback) lanes.push(ownLane);
  }
  serveWaiting();
  armWake();
}

interface Waiter { ticket: number; skip?: ReadonlySet<Lane>; stop?: () => boolean; resolve: (l: Lane) => void; reject: (e: Error) => void }
let waiters: Waiter[] = [];
const totals = () => lanes.reduce((t, l) => ({
  limit: t.limit + (laneDown(l) ? 0 : l.limit), ceiling: t.ceiling + (!l.exit && laneDown(l) ? 0 : capMax(l.exit)), inflight: t.inflight + l.inflight,
}), { limit: 0, ceiling: 0, inflight: 0 });

/** The lane with the most room, as a share of its limit, so load spreads evenly over uneven lanes. */
function freeLane(skip?: ReadonlySet<Lane>): Lane | null {
  const now = Date.now();
  if (proxiesOn() && poolInflight() >= maxPoolConcurrency()) return null;
  let best: Lane | null = null, bestLoad = 1;
  for (const l of lanes) {
    if (skip?.has(l) || coolLeft(l, now) || l.inflight >= l.limit || laneDown(l, now)) continue;
    if (l.exit && l.exit.inflight >= capMax(l.exit)) continue;   // busy with job boards and websites
    const load = l.inflight / l.limit;
    if (!best || load < bestLoad) { best = l; bestLoad = load; }
  }
  return best;
}
/** Skipping a refused lane is a preference. When every other lane is gone it must not strand the request. */
const canEver = (skip?: ReadonlySet<Lane>) => lanes.some((l) => !skip?.has(l) && !laneDown(l));

const take = (l: Lane): Lane => { l.inflight++; if (l.exit) hold(l.exit); return l; };

function admit(upTo = Infinity): void {
  if (!waiters.length || waiters[0]!.ticket > upTo) return;
  const still: Waiter[] = [];
  let full = false;   // once an unrestricted waiter finds no room, neither will the next one
  for (const w of waiters) {
    if (w.ticket > upTo) { still.push(w); continue; }
    if (w.stop?.()) { w.reject(new Error("stopped")); continue; }
    if (hasGivenUp()) { w.reject(new Error(REFUSED_MSG)); continue; }
    if (plainRefused()) { w.reject(new UseBrowser()); continue; }
    if (full && !w.skip) { still.push(w); continue; }
    const lane = freeLane(w.skip);
    if (lane) w.resolve(take(lane));
    else if (!canEver(w.skip) && !shortOutage()) w.reject(new NoProxyError());
    else { if (!canEver(w.skip)) w.skip = undefined; if (!w.skip) full = true; still.push(w); }
  }
  waiters = still;
}
onGateTurn(admit);
/** Every proxy is resting, but one is due back shortly: worth waiting for, unlike a pool that has
 *  failed its retries too. Exit.missed() makes each rest longer, so this cannot wait for ever. */
const shortOutage = () => lanes.some((l) => l.exit && l.exit.downUntil - Date.now() <= SHORT_OUTAGE_MS);

/** Nothing but a timer can wake a waiter while every lane is cooling or resting: no request is in
 *  flight, so no release will come. One timer, always set to the next moment anything can change. */
let wake: NodeJS.Timeout | null = null;
function armWake(): void {
  if (wake) { clearTimeout(wake); wake = null; }
  if (!waiters.length) return;
  const now = Date.now();
  const next = Math.min(...lanes.map((l) => Math.max(now + coolLeft(l, now), l.exit?.downUntil ?? 0)).filter((t) => t > now));
  // At least once a second, so that Stop reaches a run that is queueing here.
  wake = setTimeout(() => { wake = null; serveWaiting(); armWake(); }, Math.max(1, Math.min(1000, next - now + 10)));
}

// Three outcomes, three AIMD effects: "ok" ramps, "block" halves + cools down, "fail" (timeout /
// DNS / connection reset — trouble, but not a challenge) is NEUTRAL: it must not ramp concurrency
// (an outage where every request times out would otherwise score as a clean streak and push the lane
// toward its ceiling at the worst possible moment), and it shouldn't halve either (a flaky request
// isn't hiring.cafe telling us to back off).
type LaneResult = "ok" | "block" | "fail";
function onResult(l: Lane, r: LaneResult, startedAt: number): void {
  if (r === "ok") l.cuts = 0;
  if (r === "block") {
    l.okStreak = 0;
    // One refusal arrives as a BURST: every request already in flight comes back blocked. Halving for
    // each of them took 24 to 1 on a single event, and the climb back is +1 per 12 clean pages. Only a
    // request sent after the last cut says anything about the reduced rate.
    if (l.cutAt <= Date.now() && startedAt < l.cutAt) return;   // a cut "in the future" is a clock put back
    const cd = cooldownMs();
    l.cuts++;
    l.limit = Math.max(HTTP_MIN, Math.floor(l.limit / 2));
    l.cutAt = Date.now();
    l.cooldownUntil = Date.now() + cd;
    console.warn(`[hcgate] hiring.cafe refused ${l.exit ? `proxy ${l.exit.label()}` : "us"} → HTTP concurrency=${l.limit}, cooldown=${cd}ms`);
  } else if (r === "fail") { l.okStreak = 0; }
  else if (l.limit < capMax(l.exit) && ++l.okStreak >= rampAfter()) { l.limit++; l.okStreak = 0; }
}
/** Your own connection, refused three times over with nothing getting through between: plain requests
 *  are not coming back soon. Sending each page there first cost a whole cooldown per page (a 1,000
 *  company list took hours) while the browser was working fine. So pages go straight to the browser,
 *  and one plain request per cooldown finds out when the door is open again. */
const plainRefused = () => !proxiesOn() && !BROWSER_OFF && ownLane.cuts >= 3 && (coolLeft(ownLane) > 0 || ownLane.inflight > 0);
class UseBrowser extends Error {}

/** Nothing at all has got through for five minutes, by any route. Then a run ends with one clear reason
 *  instead of asking thousands more times; one request per cooldown still tries. */
const GIVE_UP_MS = 5 * 60_000;
const REFUSED_MSG = "hiring.cafe has refused every request for 5 minutes. Try again later, or add proxies on the System screen";
// CONTINUOUS refusal. A quiet spell in between proves nothing either way, so the clock starts again:
// otherwise the last refusal of one run made the next one, hours later, give up on its second page.
let refusedSince = 0, lastRefusedAt = 0, nextTryAt = 0;
let probing: Promise<boolean> | null = null;
const quietMs = () => Math.max(120_000, 4 * cooldownMs());
const hasGivenUp = () => refusedSince > 0 && Math.abs(Date.now() - lastRefusedAt) < quietMs() && lastRefusedAt - refusedSince > GIVE_UP_MS;
const gotThrough = () => { refusedSince = 0; };
const gotRefused = () => { const now = Date.now(); if (!refusedSince || Math.abs(now - lastRefusedAt) >= quietMs()) refusedSince = now; lastRefusedAt = now; };

function acquireHttp(skip?: ReadonlySet<Lane>): Promise<Lane> {
  if (skip && !canEver(skip)) skip = undefined;
  // Nobody ahead in the queue. Or the one request that finds out whether hiring.cafe answers again,
  // which must not be turned away for the very reason it is being sent.
  if ((!waiters.length && !poolQueued()) || hasGivenUp()) {
    const lane = freeLane(skip);
    if (lane) return Promise.resolve(take(lane));
  }
  return new Promise<Lane>((resolve, reject) => { waiters.push({ ticket: nextTicket(), skip, stop: stopCheck(), resolve, reject }); serveWaiting(); armWake(); });
}
function releaseHttp(l: Lane, r: LaneResult, startedAt: number): void {
  l.inflight--; onResult(l, r, startedAt);
  if (l.exit) release(l.exit); else serveWaiting();
  armWake();
}
onPoolChange(syncLanes);

// ── browser lane: small fixed pool (the fallback) ──
const browserLane = new Semaphore(BROWSER_MAX);
// Browser page-load timeout. The old 45s meant every blocked/stuck deep page burned a dead 45s before
// failing; a page that hasn't painted DOM in 25s is effectively blocked — failing fast + cooling down
// beats waiting. Retried once (shorter) before giving up.
const BROWSER_TIMEOUT_MS = envNum("HC_BROWSER_TIMEOUT_MS", 25000, 5000);
let browserTimeouts = 0; // CONSECUTIVE goto-timeouts across the lane — 2+ in a row reads as a block
const isTimeout = (e: unknown) => /timeout/i.test(String((e as Error)?.message ?? e));

/** Browser fallback with timeout resilience: respects the cooldown, retries a timed-out page once
 *  (shorter timeout, brief backoff), and converts REPEATED timeouts into one coordinated cooldown
 *  instead of serially burning the full timeout on every remaining page. */
async function browserFetch(url: string): Promise<string> {
  const stop = stopCheck();
  const notStopped = () => { if (stop?.()) throw new Error("stopped"); };
  if (!plainRefused()) await hcCooldownWait(); // a site that's stalling browser pages needs a pause, not more pages
  return browserLane.run(async () => {
    // With proxies on, runPage picks the proxy itself. Off, null says "your own connection".
    notStopped();   // it may have queued here for minutes
    const exit = proxiesOn() ? undefined : null;
    try {
      const html = await fetchViaBrowser(url, BROWSER_TIMEOUT_MS, exit);
      browserTimeouts = 0;
      return html;
    } catch (e) {
      if (!isTimeout(e)) throw e; // block/other → caller handles (partial-keep semantics unchanged)
      await sleep(1500 + Math.random() * 1000); // brief backoff, then one fast retry
      notStopped();
      try {
        const html = await fetchViaBrowser(url, Math.round(BROWSER_TIMEOUT_MS * 0.8), exit);
        browserTimeouts = 0;
        return html;
      } catch (e2) {
        if (isTimeout(e2) && ++browserTimeouts >= 2) {
          const cd = cooldownMs();
          browserTimeouts = 0;
          if (!proxiesOn()) { // one slow proxy says nothing about the others; its own health covers it
            ownLane.cooldownUntil = Math.max(ownLane.cooldownUntil, Date.now() + cd);
            console.warn(`[hcgate] repeated browser page timeouts → treating as a block, cooling down ${cd}ms`);
            armWake();
          }
        }
        throw e2;
      }
    }
  });
}

/** How many different proxies one page may be tried from before the browser gets it. */
const PROXY_TRIES = 3;
/** Fetch a hiring.cafe URL's HTML: HTTP-first under the adaptive gate, falling back to the fingerprinted
 *  browser on a block/failure. Throws only if BOTH lanes fail (or the active single lane fails). */
export async function hcFetchHtml(url: string): Promise<string> {
  if (hasGivenUp()) {
    // Everyone else waits for the one request that is finding out, rather than failing beside it.
    if (probing) { if (!(await probing)) throw new Error(REFUSED_MSG); }
    else if (Date.now() < nextTryAt) throw new Error(REFUSED_MSG);
    else {
      nextTryAt = Date.now() + Math.max(1000, cooldownMs());
      const p = counted(url);
      probing = p.then(() => true, () => false).finally(() => { probing = null; });
      return p;
    }
  }
  return counted(url);
}
async function counted(url: string): Promise<string> {
  try {
    const html = await fetchHtml(url);
    gotThrough();
    return html;
  } catch (e) {
    if (isBlock(e)) gotRefused();
    throw e;
  }
}

async function fetchHtml(url: string): Promise<string> {
  let refused = plainRefused();
  if (!HTTP_OFF && !plainRefused()) {
    const tried = new Set<Lane>();
    for (let attempt = 1; ; attempt++) {
      let lane: Lane;
      try { lane = await acquireHttp(tried.size ? tried : undefined); }
      catch (e) { if (e instanceof UseBrowser) break; throw e; }
      const startedAt = Date.now();
      try {
        if (COOLDOWN_MS) await sleep(Math.random() * 120); // micro-jitter so co-admitted requests don't fire in lockstep
        const html = await fetchViaHttp(url, lane.exit, true);
        lane.exit?.succeeded();
        releaseHttp(lane, "ok", startedAt); // clean → AIMD ramps
        return html;
      } catch (e) {
        const block = isBlock(e);
        refused ||= block;
        if (block) lane.exit?.refusedBy("hiring.cafe", cooldownMs());
        releaseHttp(lane, block ? "block" : "fail", startedAt); // block → back off + cooldown; timeout/network → neutral
        tried.add(lane);
        if (lane.exit && proxiesOn() && attempt < Math.min(PROXY_TRIES, lanes.length)) continue;
        if (BROWSER_OFF) throw e; // http-only mode: no fallback
        break; // fall through to the browser
      }
    }
  }
  // The browser failing for its own reason (none installed, no usable proxy, a timeout) does not undo the
  // refusal that sent us there. Losing it meant no retry, no giving up, and a message about the wrong thing.
  return browserFetch(url).catch((e: Error) => {
    if (refused && !isBlock(e) && e.message !== "stopped") throw new Error(`hiringcafe-blocked, and the browser could not help: ${e.message}`);
    throw e;
  });
}

/** Wait until at least one lane is out of its cooldown WITHOUT taking a slot — for caller-managed retry loops. */
export async function hcCooldownWait(): Promise<void> {
  const stop = stopCheck();
  for (;;) {
    const left = cooldownLeft();
    if (!left || stop?.()) return;
    await sleep(Math.min(left, 500));
  }
}
/** 0 while any lane that is not down can send. */
function cooldownLeft(): number {
  const now = Date.now();
  const up = lanes.filter((l) => !laneDown(l, now));
  return up.length ? Math.min(...up.map((l) => coolLeft(l, now))) : 0;
}

/** Current gate state (for logging/diagnostics + the System health panel). */
export function hcGateStats(): { profile: GateProfile; httpLimit: number; httpCeiling: number; httpInflight: number; waiting: number; cooldownMs: number; browserMax: number } {
  const t = totals();
  const cap = proxiesOn() ? maxPoolConcurrency() : Infinity;
  return { profile, httpLimit: Math.min(cap, t.limit), httpCeiling: Math.min(cap, t.ceiling), httpInflight: t.inflight, waiting: waiters.length, cooldownMs: cooldownLeft(), browserMax: BROWSER_MAX };
}
