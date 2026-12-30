// The proxy pool: optional extra exits for reading public pages.
//
// WHAT USES IT: hiring.cafe, company job boards, Craigslist, SimplyHired, the remote boards, Google
// News, the app stores, the Meta Ad Library and companies' own websites. Those are limited per IP
// address, so more addresses means more pages per minute.
//
// WHAT NEVER DOES: webhooks (yours, often on your own network, and carrying your data), and the
// registries and open APIs that publish a fair-use rate for each caller (SEC EDGAR, Companies House,
// GDELT, certificate logs, WARN, Product Hunt). Spreading one caller over many addresses to get past
// a published limit is not what this is for.
//
// Each exit keeps its own health. A dead proxy is rested and retried later, with the rest growing
// each time; a site that refuses one exit rests that exit FOR THAT SITE only.
//
// Nothing here touches the database: src/proxyStore.ts loads and saves the list.
import { createHash } from "node:crypto";
import net from "node:net";
import { fetch as undiciFetch, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from "undici";
import { envNum } from "./envNum.ts";
import { stopCheck } from "./fetchContext.ts";

export type ProxyScheme = "http" | "https" | "socks5";
export interface ProxyParts { scheme: ProxyScheme; host: string; port: number; username: string; password: string }
export interface ProxyConfig { enabled: boolean; perProxy: number; fallback: boolean; urls: string[] }

export const MAX_PROXIES = 5000;
export const DEFAULT_PER_PROXY = 6;
export const MAX_PER_PROXY = 200;
/** Requests in flight across the whole pool. This bounds YOUR machine: its sockets, memory and uplink. */
const MAX_TOTAL = envNum("PROXY_MAX_CONCURRENCY", 200, 1);

// ───────────────────────── reading a pasted list ─────────────────────────

/**
 * One line of a provider's list. The four shapes providers export:
 *   host:port · host:port:user:pass · user:pass@host:port · scheme://user:pass@host:port
 * Split by hand rather than with new URL(): generated passwords routinely contain "#", "/" or "@",
 * and the URL parser silently cuts the password (or the host) at one of those.
 */
export function parseProxyLine(line: string): ProxyParts | { error: string } {
  let rest = line.trim();
  let scheme: ProxyScheme = "http";
  const s = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (s) {
    const given = s[1]!.toLowerCase();
    if (given === "http" || given === "https") scheme = given;
    else if (given === "socks5" || given === "socks5h" || given === "socks") scheme = "socks5";
    else return { error: `${given} proxies are not supported (use http, https or socks5)` };
    rest = rest.slice(s[0].length);
  }
  let username = "", password = "", encoded = false;
  // host:port:user:pass is recognised first, because its password may itself hold an "@".
  const listForm = !s && /^(\[[0-9a-f:.]+\]|[^:\s/@]+):\d{1,5}:/i.test(rest);
  const at = listForm ? -1 : rest.lastIndexOf("@");
  if (at >= 0) {
    const cred = rest.slice(0, at); rest = rest.slice(at + 1);
    const c = cred.indexOf(":");
    username = c < 0 ? cred : cred.slice(0, c);
    password = c < 0 ? "" : cred.slice(c + 1);
    encoded = !!s;   // only the URL form percent-encodes its credentials
  }
  if (at >= 0 || s) rest = rest.replace(/\/+$/, "");
  const m = /^(\[[0-9a-f:.]+\]|[^:\s/]+):(\d{1,5})(?::(.*))?$/i.exec(rest);
  if (!m) return { error: "expected host:port" };
  if (m[3] !== undefined) {
    if (at >= 0) return { error: "expected host:port" };
    const c = m[3].indexOf(":");
    username = c < 0 ? m[3] : m[3].slice(0, c);
    password = c < 0 ? "" : m[3].slice(c + 1);
  }
  const host = m[1]!.replace(/^\[|\]$/g, "").toLowerCase(), port = Number(m[2]);
  if (port < 1 || port > 65535) return { error: `port ${m[2]} is out of range` };
  // Numbers and dots that are not an address ("1.2.3.999") can never connect, whatever else they look like.
  if (!net.isIP(host) && (/(^|\.)\d+$/.test(host) || !URL.canParse(`http://${host}`))) return { error: "that is not a valid address" };
  if (!net.isIP(host) && !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/.test(host)) return { error: "that is not a valid host name" };
  if (encoded) {
    try { username = decodeURIComponent(username); password = decodeURIComponent(password); } catch { /* a raw "%" in a password: keep it as typed */ }
  }
  if (password && !username) return { error: "a password needs a user name" };
  return { scheme, host, port, username, password };
}

/** The one stored spelling of a proxy, so the same line pasted in two formats is one entry. */
export function proxyUrl(p: ProxyParts): string {
  const auth = p.username ? encodeURIComponent(p.username) + (p.password ? ":" + encodeURIComponent(p.password) : "") + "@" : "";
  return `${p.scheme}://${auth}${net.isIPv6(p.host) ? `[${p.host}]` : p.host}:${p.port}`;
}

export function parseProxyList(text: string): { urls: string[]; invalid: Array<{ line: number; error: string }> } {
  const urls = new Set<string>(), invalid: Array<{ line: number; error: string }> = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const p = parseProxyLine(line);
    // The line NUMBER, never its text: the text holds a password, and this goes back to the browser.
    if ("error" in p) invalid.push({ line: i + 1, error: p.error }); else urls.add(proxyUrl(p));
  });
  return { urls: [...urls], invalid };
}

const proxyId = (url: string): string => createHash("sha1").update(url).digest("hex").slice(0, 12);

// ───────────────────────── exits and their health ─────────────────────────

export type ProxyTestResult = { ok: boolean; refused?: boolean; message: string; ms: number; at: number };

const MAX_REST_MS = 600_000;
export class Exit {
  readonly id: string;
  readonly parts: ProxyParts;
  inflight = 0;
  ok = 0;
  failed = 0;
  refused = 0;
  lastError: string | null = null;
  downUntil = 0;
  test: ProxyTestResult | null = null;
  private strikes = 0;
  private rests = 0;
  private restingFor = new Map<string, number>();   // site → until: that site refused this exit
  private agent: Dispatcher | null = null;

  constructor(readonly url: string) {
    this.id = proxyId(url);
    this.parts = parseProxyLine(url) as ProxyParts;
  }

  /** Built on first use: a 5,000-line list must not open 5,000 connection pools. */
  dispatcher(): Dispatcher {
    if (this.agent) return this.agent;
    const { scheme, host, port, username, password } = this.parts;
    const origin = `${scheme}://${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    // A new connection per request, in both kinds. A rotating gateway picks the exit address per
    // CONNECTION, so keeping one open would pin every request to a single address. The HTTP agent does
    // that with pipelining 0; the SOCKS5 one has no such option, so it is used once and closed.
    if (scheme === "socks5") return new Socks5ProxyAgent(origin, { username: username || undefined, password: password || undefined } as ConstructorParameters<typeof Socks5ProxyAgent>[1]);
    this.agent = new ProxyAgent({ uri: origin, pipelining: 0,
      ...(username ? { token: "Basic " + Buffer.from(`${username}:${password}`).toString("base64") } : {}) });
    return this.agent;
  }

  /** Playwright's form, or null when a browser cannot use this one (SOCKS5 with a password). */
  forBrowser(): { server: string; username?: string; password?: string } | null {
    const { scheme, host, port, username, password } = this.parts;
    if (scheme === "socks5" && username) return null;
    const server = `${scheme}://${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    return username ? { server, username, password } : { server };
  }

  // A rest longer than any we set means the computer's clock was put back since; ignore it.
  isDown(now = Date.now()): boolean { return now < this.downUntil && this.downUntil - now <= MAX_REST_MS; }
  restsFor(site: string, now = Date.now()): boolean { const left = (this.restingFor.get(site) ?? 0) - now; return left > 0 && left <= MAX_REST_MS; }

  succeeded(): void { this.ok++; this.strikes = 0; this.rests = 0; this.downUntil = 0; this.lastError = null; if (this.test && !this.test.ok) this.test = null; }
  refusedBy(site: string, ms = 60_000): void {
    this.refused++; this.strikes = 0;   // it carried the request and an answer came back: the proxy works
    this.restingFor.set(site, Date.now() + ms);
    if (this.restingFor.size > 500) {   // company websites are thousands of different sites
      const now = Date.now();
      for (const [k, until] of this.restingFor) if (until <= now) this.restingFor.delete(k);
    }
  }
  /** A request did not get through. Three misses in a row rest the exit; a refused login cannot fix
   *  itself, so that rests it at once. `anySite` is for company websites, plenty of which are simply
   *  dead: a timeout there says little about the proxy, so it takes ten in a row unless the error
   *  came from the proxy itself. Otherwise three dead sites would bench a healthy gateway. */
  missed(e: unknown, anySite = false): void {
    this.failed++;
    this.lastError = describeProxyError(e);
    const badLogin = /user name or password/.test(this.lastError);
    const proxysFault = badLogin || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(errorChain(e));
    if (++this.strikes < (anySite && !proxysFault ? 10 : 3) && !badLogin) return;
    this.strikes = 0;
    const ms = badLogin ? MAX_REST_MS : Math.min(MAX_REST_MS, 20_000 * 3 ** this.rests++);
    this.downUntil = Date.now() + ms;
    console.warn(`[proxy] ${this.label()} is not working (${this.lastError}); resting it for ${Math.round(ms / 1000)}s`);
    notify();
  }

  label(): string { return `${net.isIPv6(this.parts.host) ? `[${this.parts.host}]` : this.parts.host}:${this.parts.port}`; }
  close(): void { const a = this.agent; this.agent = null; void a?.close().catch(() => {}); }
}

function errorChain(e: unknown): string {
  const out: string[] = [];
  for (let x = e as { message?: string; code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) {
    out.push(`${x.code ?? ""} ${x.message ?? ""}`);
  }
  return out.join(" | ");
}

/** What went wrong, in words the owner can act on. Never includes the proxy's credentials. */
export function describeProxyError(e: unknown): string {
  const t = errorChain(e);
  if (/\b407\b|proxy auth|authentication failed|username\/password/i.test(t)) return "the proxy refused the user name or password";
  const tunnel = /Proxy response \((\d{3})\)/i.exec(t);
  if (tunnel) return `the proxy answered ${tunnel[1]} instead of connecting`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(t)) return "the proxy's host name does not exist";
  if (/ECONNREFUSED/i.test(t)) return "the proxy refused the connection";
  if (/timeout|timed out|ETIMEDOUT|aborted/i.test(t)) return "it did not answer in time";
  if (/ECONNRESET|socket|EPIPE|other side closed/i.test(t)) return "the connection dropped";
  if (/CERT|SSL|TLS/i.test(t)) return "the secure connection failed";
  return "the connection failed";
}

// ───────────────────────── the pool ─────────────────────────

let config: ProxyConfig = { enabled: false, perProxy: DEFAULT_PER_PROXY, fallback: false, urls: [] };
let exits: Exit[] = [];
let cursor = 0;
const listeners = new Set<() => void>();
/** Called when the list, the settings or an exit's health changes, so the rate gate can re-plan. */
export function onPoolChange(fn: () => void): void { listeners.add(fn); }
function notify(): void { for (const fn of listeners) fn(); serveWaiting(); }

/** Requests at once through one proxy: the setting, scaled by the fetch-speed dial. One number for every
 *  kind of request, or whichever kind had the higher one would keep the other out. */
let speed = 1;
export function setPoolSpeed(mul: number): void { speed = mul; }
export const perExit = (): number => Math.max(1, Math.round(config.perProxy * speed));

export function configureProxies(next: ProxyConfig): void {
  const before = new Map(exits.map((e) => [e.url, e]));
  exits = [...new Set(next.urls)].map((u) => before.get(u) ?? new Exit(u));   // an edit keeps the health of what stays
  const kept = new Set(exits);
  for (const e of before.values()) if (!kept.has(e)) e.close();
  config = { ...next, urls: exits.map((e) => e.url), perProxy: Math.min(MAX_PER_PROXY, Math.max(1, Math.round(next.perProxy) || DEFAULT_PER_PROXY)) };
  notify();
}
export const proxyConfig = (): ProxyConfig => config;
export const proxiesOn = (): boolean => config.enabled && exits.length > 0;
export const allExits = (): Exit[] => exits;
export const maxPoolConcurrency = (): number => MAX_TOTAL;

/** How many requests the pool can carry at once right now. 0 when proxies are off. */
export function poolCapacity(): number {
  if (!proxiesOn()) return 0;
  const now = Date.now();
  return Math.min(MAX_TOTAL, exits.reduce((n, e) => n + (e.isDown(now) ? 0 : perExit()), 0));
}
/** A worker count that grows with the pool. Without this the callers' own limits, sized for one IP
 *  address, would leave most of the pool idle however many proxies were added. */
export const scaleWithPool = (base: number, cap: number): number => Math.max(base, Math.min(cap, poolCapacity()));

export class NoProxyError extends Error {
  constructor(why = exits.length === 1 ? "yours is failing" : `all ${exits.length} are failing`) {
    super(`no working proxy: ${why} (see System → Proxies)`);
    this.name = "NoProxyError";
  }
}

/** The least busy exit that works and that `site` is not refusing. Ties go round the list in turn. */
export function pickExit(site: string, skip?: ReadonlySet<Exit>, usable: (e: Exit) => boolean = () => true): Exit | null {
  const now = Date.now();
  let best: Exit | null = null, resting: Exit | null = null;
  for (let i = 0; i < exits.length; i++) {
    const e = exits[(cursor + i) % exits.length]!;
    if (e.isDown(now) || skip?.has(e) || !usable(e)) continue;
    if (e.restsFor(site, now)) { resting ??= e; continue; }
    if (!best || e.inflight < best.inflight) best = e;
    if (best.inflight === 0) break;
  }
  if (exits.length) cursor = (cursor + 1) % exits.length;
  return best ?? (skip?.size ? null : resting);   // all resting for this site: still better than not asking
}

// Every request through the pool is counted here, whoever sends it, so the per-proxy setting and the
// overall ceiling hold for job boards and websites as well as for hiring.cafe.
let inflightTotal = 0;
export const poolInflight = (): number => inflightTotal;
export function hold(exit: Exit): void { exit.inflight++; inflightTotal++; }
export function release(exit: Exit): void { exit.inflight--; inflightTotal--; serveWaiting(); }

// ONE QUEUE FOR BOTH KINDS OF REQUEST. hiring.cafe requests wait in the rate gate (sources/hcGate.ts),
// everything else waits here, and a freed slot goes to whichever has waited longest. Two separate queues
// let either side starve the other for as long as it stayed busy.
interface PoolWaiter {
  ticket: number; site: string; tried: ReadonlySet<Exit>; stop?: () => boolean; signal?: AbortSignal | null;
  resolve: (e: Exit | null) => void; reject: (e: unknown) => void;
}
let queue: PoolWaiter[] = [];
let tickets = 0;
export const poolQueued = (): number => queue.length;
export const nextTicket = (): number => ++tickets;
let gateTurn: ((upTo: number) => void) | null = null;
/** The rate gate's half of the queue: admit whoever took a ticket no later than `upTo`. */
export function onGateTurn(fn: (upTo: number) => void): void { gateTurn = fn; }

let tick: NodeJS.Timeout | null = null;
export function serveWaiting(): void {
  const waiting = queue; queue = [];
  const still: PoolWaiter[] = [];
  for (const w of waiting) {
    gateTurn?.(w.ticket);
    if (w.stop?.()) { w.reject(new Error("stopped")); continue; }
    if (w.signal?.aborted) { w.reject(w.signal.reason); continue; }
    const exit = roomFor(w);
    if (exit === "wait") still.push(w); else w.resolve(exit);
  }
  queue = still.concat(queue);
  gateTurn?.(Infinity);
  // Nothing announces the end of a rest or a Stop, so look again twice a second while anyone waits.
  if (queue.length) tick ??= setTimeout(() => { tick = null; serveWaiting(); }, 500);
}

/** Every exit is resting, but one is due back this soon: worth waiting for. Exit.missed() makes each
 *  rest longer, so a pool that is really dead stops qualifying. */
export const SHORT_OUTAGE_MS = 30_000;

/** Take a slot on a suitable exit. Null when there is none to wait for. */
function roomFor({ site, tried }: PoolWaiter): Exit | null | "wait" {
  const now = Date.now();
  const up = exits.filter((e) => !e.isDown(now) && !tried.has(e));
  if (!up.length) return tried.size || !exits.length || Math.min(...exits.map((e) => e.downUntil)) - now > SHORT_OUTAGE_MS ? null : "wait";
  if (inflightTotal >= MAX_TOTAL) return "wait";
  const willing = up.some((e) => !e.restsFor(site, now));   // someone this site accepts: wait for those
  const exit = pickExit(site, tried, (e) => e.inflight < perExit() && (!willing || !e.restsFor(site, now)));
  if (!exit) return "wait";
  hold(exit);
  return exit;
}
const takeExit = (site: string, tried: ReadonlySet<Exit>, stop?: () => boolean, signal?: AbortSignal | null): Promise<Exit | null> =>
  new Promise((resolve, reject) => { queue.push({ ticket: nextTicket(), site, tried, stop, signal, resolve, reject }); serveWaiting(); });

/** One request through one exit. Keeps that exit's health; decides nothing about retries. With `held`
 *  the caller already took the slot, and gives it back itself. */
export async function fetchVia(exit: Exit, url: string, init: RequestInit = {}, anySite = false, held = false): Promise<Response> {
  if (!held) hold(exit);
  let dispatcher: Dispatcher | null = null;
  try {
    dispatcher = exit.dispatcher();
    return await undiciFetch(url, { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
  } catch (e) { exit.missed(e, anySite); throw e; }
  finally {
    if (!held) release(exit);
    if (exit.parts.scheme === "socks5") void dispatcher?.close().catch(() => {});   // waits for the body being read
  }
}

const ATTEMPTS = 3;
/**
 * fetch(), through the pool when proxies are on and exactly global fetch when they are not.
 * A request that fails, or that the site refuses (403/429), is tried again from another exit.
 * With every exit down it uses your own connection only if you allowed that, and otherwise throws.
 *
 * Pass `timeoutMs`, not a ready-made AbortSignal.timeout: that clock would already be running while the
 * request waits its turn for a proxy.
 */
export async function netFetch(url: string, init: RequestInit = {}, opts: { anySite?: boolean; timeoutMs?: number; allowance?: Allowance } = {}): Promise<Response> {
  const direct = () => {
    const signal = clock();
    return done(fetch(url, signal ? { ...init, signal } : init));
  };
  let startedAt = 0;
  const clock = (): AbortSignal | null => {
    const ms = opts.allowance?.left ?? opts.timeoutMs;
    if (!ms && !opts.allowance) return null;
    startedAt = performance.now();
    return ms! > 0 ? AbortSignal.timeout(Math.ceil(ms!)) : AbortSignal.abort(new DOMException("The allowed time is used up", "TimeoutError"));
  };
  const done = async (r: Promise<Response>): Promise<Response> => {
    try { return await r; }
    finally { if (opts.allowance && startedAt) opts.allowance.left -= performance.now() - startedAt; }
  };
  if (!proxiesOn()) return direct();
  return done(throughPool(url, init, opts, clock, () => { const signal = clock(); return fetch(url, signal ? { ...init, signal } : init); }));
}
/** Time several requests share, such as the hops of a redirect. Waiting for a proxy does not use it up. */
export interface Allowance { left: number }

/** The proxy is busy until the page has been read, not only until it starts arriving. A caller that never
 *  reads a large one gives the slot back when its time is up. */
function holdUntilRead(res: Response, exit: Exit, signal?: AbortSignal | null): Response {
  let held = true;
  const free = () => { if (!held) return; held = false; clearTimeout(limit); signal?.removeEventListener("abort", free); release(exit); };
  const limit = setTimeout(free, 60_000); limit.unref?.();
  if (!res.body || res.status > 599) { free(); return res; }   // a made-up status can't be put on a new Response
  signal?.addEventListener("abort", free);
  const from = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(to) {
      try { const { done, value } = await from.read(); if (done) { free(); to.close(); } else to.enqueue(value); }
      catch (e) { free(); to.error(e); }
    },
    cancel(why) { free(); return from.cancel(why); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 1 << 20 }));   // reads ahead, so a page nobody opens still finishes
  const out = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  Object.defineProperties(out, { url: { value: res.url }, redirected: { value: res.redirected } });
  return out;
}

async function throughPool(url: string, init: RequestInit, opts: { anySite?: boolean }, clock: () => AbortSignal | null, direct: () => Promise<Response>): Promise<Response> {
  const stop = stopCheck();
  const site = new URL(url).hostname;
  const method = (init.method ?? "GET").toUpperCase();
  const attempts = method === "GET" || method === "HEAD" ? ATTEMPTS : 1;
  const tried = new Set<Exit>();
  let last: Response | null = null, lastErr: unknown = null;
  let signal = init.signal;
  for (let i = 0; i < attempts; i++) {
    const exit = await takeExit(site, tried, stop, signal);
    if (!exit) break;
    tried.add(exit);
    if (i === 0) signal = clock() ?? signal;   // one allowance for all the tries
    let handedOn = false;
    try {
      const res = await fetchVia(exit, url, { ...init, signal }, opts.anySite, true);
      if (res.status !== 403 && res.status !== 429) { exit.succeeded(); void last?.body?.cancel().catch(() => {}); handedOn = true; return holdUntilRead(res, exit, signal); }
      exit.refusedBy(site);
      void last?.body?.cancel().catch(() => {});
      last = res;
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) throw e;   // the caller's time is up: another try could not finish
    } finally { if (!handedOn) release(exit); }
  }
  if (last) return last;
  if (!proxiesOn()) return direct();   // the list was emptied or switched off while this waited
  if (!tried.size || exits.every((e) => e.isDown())) {
    if (config.fallback) return direct();
    throw new NoProxyError();
  }
  throw lastErr;
}

// ───────────────────────── what the dashboard shows ─────────────────────────

export interface ProxyRow {
  id: string; address: string; scheme: ProxyScheme; hasLogin: boolean; browserOk: boolean;
  state: "working" | "resting" | "refused" | "untested"; restSec: number;
  ok: number; failed: number; refused: number; inflight: number; lastError: string | null; test: ProxyTestResult | null;
}
/** Never includes the user name, the password or the stored URL. */
export function proxyRows(): ProxyRow[] {
  const now = Date.now();
  return exits.map((e) => ({
    id: e.id, address: e.label(), scheme: e.parts.scheme, hasLogin: !!e.parts.username, browserOk: !!e.forBrowser(),
    state: e.isDown(now) ? "resting" : e.test && !e.test.ok ? (e.test.refused ? "refused" : "resting") : e.ok || e.test?.ok ? "working" : "untested",
    restSec: Math.max(0, Math.ceil((e.downUntil - now) / 1000)),
    ok: e.ok, failed: e.failed, refused: e.refused, inflight: e.inflight, lastError: e.lastError, test: e.test,
  }));
}
/** Resting now, or could not be reached in its last test. The same rule "Remove failing" acts on. One that
 *  hiring.cafe refused is not failing: it carried the request, and other sites may accept it. */
export const isFailing = (e: Exit): boolean => e.isDown() || (!!e.test && !e.test.ok && !e.test.refused);
export function poolSummary(): { on: boolean; total: number; failing: number; capacity: number } {
  return { on: proxiesOn(), total: exits.length, failing: exits.filter(isFailing).length, capacity: poolCapacity() };
}
