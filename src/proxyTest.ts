// "Do my proxies work?", answered by asking for the page they are needed for. A generic IP-echo site
// would call a proxy fine that hiring.cafe refuses, and would tell a third party about it.
import { allExits, describeProxyError, type Exit, maxPoolConcurrency } from "./proxy.ts";
import { fetchViaHttp } from "./sources/transports.ts";
import { Semaphore } from "./sources/browser.ts";

const AT_ONCE = 40;
let running: { done: number; total: number } | null = null;
export const proxyTestProgress = (): { done: number; total: number } | null => running;

export async function testExit(exit: Exit, url = "https://hiring.cafe/"): Promise<void> {
  const t = Date.now();
  const result = (ok: boolean, message: string, refused = false) => { exit.test = { ok, refused, message, ms: Date.now() - t, at: Date.now() }; };
  try {
    await fetchViaHttp(url, exit);
    exit.succeeded();
    result(true, "works");
  } catch (e) {
    const msg = (e as Error).message;
    if (/blocked/.test(msg)) {
      exit.refusedBy("hiring.cafe");
      result(false, "connects, but hiring.cafe refuses this address", true);
    } else if (/hiring\.cafe answered HTTP/.test(msg)) result(true, "connects; hiring.cafe itself is having problems");   // says nothing against the proxy
    else result(false, describeProxyError(e));
  }
}

/** Test the whole list, or only `ids`. Returns false when a test is already running. */
export function startProxyTest(ids?: string[]): boolean {
  if (running) return false;
  const want = ids ? new Set(ids) : null;
  const list = allExits().filter((e) => !want || want.has(e.id));
  const mine = running = { done: 0, total: list.length };
  const sem = new Semaphore(Math.min(AT_ONCE, maxPoolConcurrency()));
  void Promise.all(list.map((e) => sem.run(async () => { await testExit(e); mine.done++; })))
    .catch((e) => console.error("[proxy] test failed:", e))
    .finally(() => { running = null; });
  return true;
}
