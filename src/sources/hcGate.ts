// Adaptive concurrency gate for ALL hiring.cafe access (scheduled search, /org/ scans, account
// checks). One shared governor so we go FAST when hiring.cafe is happy and back off only when it
// actually throttles — instead of a fixed low concurrency that's slow even when we could push.
//
// AIMD (the TCP congestion idea): additive-increase while healthy, multiplicative-decrease on a
// block. On a Cloudflare "blocked" error we halve the concurrency limit and pause the WHOLE
// hiring.cafe pipeline for a short cooldown (a block means the IP/session is hot — hammering in
// parallel makes it worse). A streak of clean results ramps the limit back toward the ceiling.
// Waiter-queue based (no busy-polling), so thousands of queued companies cost nothing while waiting.
import { sleep } from "./browser.ts";

const MAX = Math.max(1, Number(process.env.HC_MAX_CONCURRENCY ?? 6));   // ceiling when healthy
const MIN = 1;                                                          // floor under throttling
const COOLDOWN_MS = Math.max(0, Number(process.env.HC_COOLDOWN_MS ?? 15000)); // global pause after a block
const RAMP_AFTER = Math.max(1, Number(process.env.HC_RAMP_AFTER ?? 8)); // +1 concurrency per N clean results

let limit = MAX;
let inflight = 0;
let okStreak = 0;
let cooldownUntil = 0;
const waiters: Array<() => void> = [];

const isBlock = (e: unknown) => /block/i.test(String((e as Error)?.message ?? e));

/** Admit as many queued waiters as the current limit + cooldown allow. */
function admit(): void {
  while (waiters.length && Date.now() >= cooldownUntil && inflight < limit) {
    inflight++;
    waiters.shift()!();
  }
}

/** AIMD update after each fetch finishes. */
function onResult(blocked: boolean): void {
  if (blocked) {
    limit = Math.max(MIN, Math.floor(limit / 2));      // multiplicative decrease
    cooldownUntil = Date.now() + COOLDOWN_MS;           // pause the whole pipeline briefly
    okStreak = 0;
    console.warn(`[hcgate] hiring.cafe block → concurrency=${limit}, cooldown=${COOLDOWN_MS}ms`);
    if (COOLDOWN_MS) setTimeout(admit, COOLDOWN_MS + 10); // resume after the cooldown
  } else if (limit < MAX && ++okStreak >= RAMP_AFTER) {
    limit++; okStreak = 0;                              // additive increase
  }
}

function acquire(): Promise<void> {
  if (Date.now() >= cooldownUntil && inflight < limit) { inflight++; return Promise.resolve(); }
  return new Promise<void>((res) => waiters.push(res));
}

/** Run a hiring.cafe fetch under the adaptive gate. A thrown "…blocked" error drives the backoff. */
export async function hcRun<T>(fn: () => Promise<T>): Promise<T> {
  await acquire();
  if (COOLDOWN_MS) await sleep(Math.random() * 150); // micro-jitter so co-admitted tasks don't fire in lockstep
  let blocked = false;
  try {
    return await fn();
  } catch (e) {
    blocked = isBlock(e);
    throw e;
  } finally {
    inflight--;
    onResult(blocked);
    admit();
  }
}

/** Wait out any active global cooldown WITHOUT taking a slot — for caller-managed retry loops. */
export async function hcCooldownWait(): Promise<void> {
  while (Date.now() < cooldownUntil) await sleep(Math.min(cooldownUntil - Date.now(), 500));
}

/** Current gate state (for logging/diagnostics). */
export function hcGateStats(): { limit: number; inflight: number; waiting: number; cooldownMs: number } {
  return { limit, inflight, waiting: waiters.length, cooldownMs: Math.max(0, cooldownUntil - Date.now()) };
}
