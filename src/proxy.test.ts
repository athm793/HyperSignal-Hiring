// The proxy pool against real proxies: small HTTP CONNECT and SOCKS5 servers on this machine, in front
// of a local "site". Nothing here leaves the computer. Run: npm test
process.env.HC_TRANSPORT = "http";
process.env.HC_COOLDOWN_MS = "60";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

const P = await import("./proxy.ts");
const gate = await import("./sources/hcGate.ts");
const { testExit } = await import("./proxyTest.ts");

const servers: Array<http.Server | net.Server> = [];
const sockets = new Set<net.Socket>();
const listen = async (s: http.Server | net.Server): Promise<number> => {
  servers.push(s); s.on("connection", (c: net.Socket) => { sockets.add(c); c.on("close", () => sockets.delete(c)); c.on("error", () => {}); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
after(() => { P.configureProxies({ enabled: false, perProxy: 6, fallback: false, urls: [] }); for (const s of servers) s.close(); for (const c of sockets) c.destroy(); });

// The site. `via` is which proxy a request came through, told apart by the proxy's own local port.
let refuse = new Set<string>(), hang = false, busy = 0, peak = 0, hold = 0;
const byPort = new Map<number, string>();
const seen: string[] = [];
const sitePort = await listen(http.createServer(async (req, res) => {
  const via = byPort.get(req.socket.remotePort!) ?? "direct"; seen.push(via);
  if (hang) return;
  busy++; peak = Math.max(peak, busy);
  if (hold) await new Promise((r) => setTimeout(r, hold));
  busy--;
  res.statusCode = refuse.has(via) ? 403 : 200; res.end(`via ${via}`);
}));
const site = `http://127.0.0.1:${sitePort}/x`;

interface Fake { url: string; count: () => number; stop: () => void }
async function httpProxy(name: string, login?: string): Promise<Fake> {
  let n = 0;
  const s = http.createServer((_q, r) => { r.statusCode = 501; r.end(); });
  s.on("connect", (req: http.IncomingMessage, client: net.Socket) => {
    client.on("error", () => {});
    if (login && req.headers["proxy-authorization"] !== "Basic " + Buffer.from(login).toString("base64")) { client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); return; }
    n++;
    const [h, p] = req.url!.split(":");
    const up = net.connect(Number(p), h, () => { byPort.set(up.localPort!, name); client.write("HTTP/1.1 200 OK\r\n\r\n"); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy()); client.on("close", () => up.destroy());
  });
  const port = await listen(s);
  return { url: `http://${login ? login.split(":").map(encodeURIComponent).join(":") + "@" : ""}127.0.0.1:${port}`, count: () => n, stop: () => { s.close(); s.closeAllConnections(); } };
}
async function socksProxy(name: string, user: string, pass: string): Promise<Fake> {
  let n = 0;
  const s = net.createServer((c) => {
    c.once("data", () => { c.write(Buffer.from([5, 2]));
      c.once("data", (d) => {
        const u = d.subarray(2, 2 + d[1]!).toString(), pw = d.subarray(3 + d[1]!).toString();
        if (u !== user || pw !== pass) { c.end(Buffer.from([1, 1])); return; }
        c.write(Buffer.from([1, 0]));
        c.once("data", (r) => {
          n++;
          const host = r[3] === 1 ? [...r.subarray(4, 8)].join(".") : r.subarray(5, 5 + r[4]!).toString(), port = r.readUInt16BE(r.length - 2);
          const up = net.connect(port, host, () => { byPort.set(up.localPort!, name); c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); up.pipe(c); c.pipe(up); });
          up.on("error", () => c.destroy()); c.on("close", () => up.destroy());
        });
      });
    });
  });
  const port = await listen(s);
  return { url: `socks5://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:${port}`, count: () => n, stop: () => s.close() };
}
const DEAD = "http://127.0.0.1:1";
const use = (urls: string[], more: Partial<{ perProxy: number; fallback: boolean; enabled: boolean }> = {}) => {
  P.configureProxies({ enabled: false, perProxy: 6, fallback: false, urls: [] });   // forget earlier health
  P.configureProxies({ enabled: true, perProxy: 6, fallback: false, urls, ...more });
};
const restFor = (sec: number) => { for (const e of P.allExits()) e.downUntil = Date.now() + sec * 1000; };
beforeEach(() => { refuse = new Set(); hang = false; hold = 0; peak = 0; seen.length = 0; });

test("every format providers export is read, and the same proxy twice is one", () => {
  const ok = (l: string) => { const p = P.parseProxyLine(l); assert.ok(!("error" in p), `${l}: ${JSON.stringify(p)}`); return p as Exclude<typeof p, { error: string }>; };
  assert.deepEqual(ok("1.2.3.4:8080"), { scheme: "http", host: "1.2.3.4", port: 8080, username: "", password: "" });
  assert.deepEqual(ok("gw.example.com:7000:user-cc-us:p:a#s/s@1"), { ...ok("gw.example.com:7000"), username: "user-cc-us", password: "p:a#s/s@1" } , "a password may hold : # / and @");
  assert.equal(ok("user:pa@ss@h.example:80").password, "pa@ss");
  assert.deepEqual(ok("socks5h://u:p%40ss@h.example:1080/"), { scheme: "socks5", host: "h.example", port: 1080, username: "u", password: "p@ss" });
  assert.equal(ok("http://[2001:db8::1]:3128").host, "2001:db8::1");
  for (const bad of ["", "host", "host:99999", "host:0", "ftp://h:1", "http://h", "h ost:80", "http://:pw@h:80", "-:80"]) assert.ok("error" in P.parseProxyLine(bad), `"${bad}" should be refused`);
  const list = P.parseProxyList("# mine\r\n1.2.3.4:80:u:p\n\nhttp://u:p@1.2.3.4:80\nnonsense secret-text\n");
  assert.equal(list.urls.length, 1);
  assert.deepEqual(list.invalid.map((i) => i.line), [5]);
  assert.ok(!JSON.stringify(list.invalid).includes("secret-text"), "a rejected line is never echoed: it may hold a password");
});

test("off, nothing changes: the ordinary fetch is used", async () => {
  const p = await httpProxy("off");
  use([p.url], { enabled: false });
  assert.equal(await (await P.netFetch(site)).text(), "via direct");
  assert.equal(p.count(), 0); assert.equal(P.poolCapacity(), 0); assert.equal(P.scaleWithPool(8, 64), 8);
});

test("on, requests go through the proxies in turn, with their logins (HTTP and SOCKS5)", async () => {
  const a = await httpProxy("a", "user:p@ss:w#rd"), b = await httpProxy("b"), c = await socksProxy("c", "su", "s:p@ss");
  use([a.url, b.url, c.url]);
  for (let i = 0; i < 9; i++) assert.equal((await P.netFetch(site)).status, 200);
  assert.deepEqual([a.count(), b.count(), c.count()], [3, 3, 3]);
  assert.ok(!seen.includes("direct"));
});

test("a refused or dead proxy is skipped, and your own address is not used behind your back", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b");
  use([a.url, b.url]); refuse.add("a");
  for (let i = 0; i < 6; i++) assert.equal((await P.netFetch(site)).status, 200);
  assert.equal(a.count(), 1, "refused once by this site, then left alone for it");
  use([DEAD, b.url]);
  for (let i = 0; i < 8; i++) assert.equal(await (await P.netFetch(site)).text(), "via b");
  assert.equal(P.proxyRows()[0]!.state, "resting");
  seen.length = 0; use([DEAD]); restFor(60);
  await assert.rejects(P.netFetch(site), P.NoProxyError);
  assert.deepEqual(seen, [], "no request left from this computer directly");
  use([DEAD], { fallback: true }); restFor(60);
  assert.equal(await (await P.netFetch(site)).text(), "via direct", "unless you allowed it");
});

test("a short outage of the only proxy is waited out, not turned into thousands of failures", async () => {
  const a = await httpProxy("a"); use([a.url]); restFor(1);
  const t = Date.now();
  const r = await Promise.all(Array.from({ length: 20 }, () => P.netFetch(site, {}, { timeoutMs: 700 })));
  assert.ok(r.every((x) => x.status === 200), "and the wait does not eat into the request's own time");
  assert.ok(Date.now() - t >= 900);
});

test("every kind of request keeps to the per-proxy setting", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b"); use([a.url, b.url], { perProxy: 2 }); hold = 40;
  await Promise.all(Array.from({ length: 30 }, () => P.netFetch(site).then((r) => r.text())));
  assert.ok(peak <= 4 && peak >= 3, `2 proxies x 2 at once, saw ${peak}`);
  assert.equal(P.poolInflight(), 0);
});

test("a wrong password rests the proxy at once and is named", async () => {
  const a = await httpProxy("a", "u:right");
  use([a.url.replace("right", "wrong")]);
  await assert.rejects(P.netFetch(site));
  assert.equal(P.proxyRows()[0]!.state, "resting");
  assert.match(P.proxyRows()[0]!.lastError!, /user name or password/);
});

test("dead company websites do not bench a healthy proxy", async () => {
  const a = await httpProxy("a"); use([a.url]);
  for (let i = 0; i < 6; i++) await P.netFetch("http://127.0.0.1:1/", {}, { anySite: true }).catch(() => {});
  assert.notEqual(P.proxyRows()[0]!.state, "resting");
  assert.equal((await P.netFetch(site)).status, 200);
});

test("a caller's timeout is respected, not multiplied by the retries", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b"); use([a.url, b.url]); hang = true;
  const t = Date.now();
  await assert.rejects(P.netFetch(site, { signal: AbortSignal.timeout(300) }));
  assert.ok(Date.now() - t < 1500);
});

test("what the dashboard gets never holds a user name or password", async () => {
  use(["http://secretuser:secretpass@h.example:80", "socks5://secretuser:secretpass@h2.example:1080"]);
  const out = JSON.stringify([P.proxyRows(), P.poolSummary()]);
  assert.ok(!/secretuser|secretpass/.test(out), out);
  assert.equal(P.proxyRows()[1]!.browserOk, false, "a browser cannot log in to SOCKS5");
});

test("editing the list keeps the health of the proxies that stay", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b"); use([a.url]);
  await P.netFetch(site);
  P.configureProxies({ ...P.proxyConfig(), urls: [b.url, a.url] });
  assert.deepEqual(P.proxyRows().map((r) => r.ok), [0, 1]);
});

test("callers get more workers as the pool grows, up to the cap", () => {
  use(Array.from({ length: 10 }, (_, i) => `http://h${i}.example:80`));
  assert.equal(P.poolCapacity(), 60); assert.equal(P.scaleWithPool(8, 64), 60); assert.equal(P.scaleWithPool(8, 32), 32);
  use(Array.from({ length: 5000 }, (_, i) => `http://h${i}.example:80`));
  assert.equal(P.poolCapacity(), 200, "PROXY_MAX_CONCURRENCY bounds this computer");
});

// ── the hiring.cafe gate, one lane per proxy ──
test("the gate runs the proxies side by side, each within its own limit", async () => {
  const ps = await Promise.all(["a", "b", "c", "d"].map((n) => httpProxy(n)));
  use(ps.map((p) => p.url), { perProxy: 3 }); gate.setGateProfile("normal"); hold = 250;
  await Promise.all(Array.from({ length: 48 }, () => gate.hcFetchHtml(site)));
  assert.ok(peak > 8 && peak <= 12, `4 proxies x 3 at once, saw ${peak}`);
  assert.ok(ps.every((p) => p.count() >= 6), `spread over all four: ${ps.map((p) => p.count())}`);
  assert.equal(gate.hcGateStats().httpInflight, 0);
});

test("one refused proxy slows down alone, and its pages are fetched by the others", async () => {
  const ps = await Promise.all(["a", "b", "c"].map((n) => httpProxy(n)));
  use(ps.map((p) => p.url), { perProxy: 4 }); refuse.add("a");
  const pages = await Promise.all(Array.from({ length: 30 }, () => gate.hcFetchHtml(site)));
  assert.ok(pages.every((h) => /via [bc]/.test(h)), "no page was lost");
  assert.equal(gate.hcGateStats().cooldownMs, 0, "the pool as a whole is not cooling down");
});

test("a burst of refusals is one event: the lane halves once, not once per request", async () => {
  const a = await httpProxy("a"); use([a.url], { perProxy: 16 }); refuse.add("a"); hold = 40;
  await Promise.allSettled(Array.from({ length: 16 }, () => gate.hcFetchHtml(site)));
  assert.equal(gate.hcGateStats().httpLimit, 8);
});

test("with every proxy dead the gate says so instead of hanging", async () => {
  use([DEAD, "http://127.0.0.1:2"]); restFor(60);
  const r = await Promise.race([
    Promise.allSettled(Array.from({ length: 12 }, () => gate.hcFetchHtml(site))),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("hung")), 25_000)),
  ]);
  assert.ok(r.every((x) => x.status === "rejected"));
  assert.ok(!seen.includes("direct"));
});

test("turning proxies off mid-run hands waiting requests back to your own connection", async () => {
  const a = await httpProxy("a"); use([a.url], { perProxy: 1 }); hold = 40;
  const all = Promise.all(Array.from({ length: 10 }, () => gate.hcFetchHtml(site)));
  await new Promise((r) => setTimeout(r, 60));
  P.configureProxies({ ...P.proxyConfig(), enabled: false });
  assert.equal((await all).length, 10);
  assert.ok(seen.includes("direct"));
});

test("the Test button tells a dead proxy from one the site refuses", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b"); use([a.url, b.url, DEAD]); refuse.add("b");
  for (const e of P.allExits()) await testExit(e, site);
  const rows = P.proxyRows();
  assert.deepEqual(rows.map((r) => r.state), ["working", "refused", "resting"]);
  assert.match(rows[1]!.test!.message, /connects, but hiring\.cafe refuses/);
  assert.match(rows[2]!.test!.message, /refused the connection/);
});

test("a proxy is not blamed when hiring.cafe is down, nor deleted for being refused", async () => {
  const a = await httpProxy("a"), b = await httpProxy("b"); use([a.url, b.url]); refuse.add("b");
  await testExit(P.allExits()[1]!, site);
  const down = http.createServer((_q, r) => { r.statusCode = 503; r.end(); });
  await testExit(P.allExits()[0]!, `http://127.0.0.1:${await listen(down)}/`);
  assert.deepEqual(P.proxyRows().map((r) => r.state), ["working", "refused"]);
  assert.equal(P.poolSummary().failing, 0);
});

test("a mistyped address is refused when pasted, and one already saved cannot use up the slots", async () => {
  for (const bad of ["1.2.3.999:8080", "10.0.0.256:80", "1.2.3:80", "http://999.1.1.1:80"]) assert.ok("error" in P.parseProxyLine(bad), bad);
  for (const good of ["1.2.3.4:80", "gate_1.example.com:80", "[::1]:80", "proxy2:80"]) assert.ok(!("error" in P.parseProxyLine(good)), good);
  use([DEAD], { perProxy: 2 });
  P.allExits()[0]!.dispatcher = () => { throw new TypeError("Invalid URL"); };   // as a bad line saved earlier did
  for (let i = 0; i < 2; i++) await assert.rejects(P.netFetch(site, {}, { timeoutMs: 1000 }));
  assert.equal(P.poolInflight(), 0);
});

test("hiring.cafe and everything else share a busy proxy, whoever waited longest first", async () => {
  const a = await httpProxy("shared"); hold = 20;
  for (const profile of ["gentle", "normal", "aggressive"] as const) {
    gate.setGateProfile(profile);
    use([a.url], { perProxy: 4 });
    let run = true, others = 0;
    const loops = Array.from({ length: 12 }, async () => { while (run) { await (await P.netFetch(site)).text(); others++; } });
    const t = Date.now();
    for (let i = 0; i < 3; i++) await gate.hcFetchHtml(site);
    assert.ok(Date.now() - t < 5000, `${profile}: hiring.cafe waited ${Date.now() - t}ms`);
    run = false; await Promise.all(loops);
    run = true; const cafe = Array.from({ length: 12 }, async () => { while (run) await gate.hcFetchHtml(site); });
    const t2 = Date.now(), had = others;
    for (let i = 0; i < 3; i++) { await (await P.netFetch(site)).text(); others++; }
    assert.ok(Date.now() - t2 < 5000 && others > had, `${profile}: the others waited ${Date.now() - t2}ms`);
    run = false; await Promise.all(cafe);
    assert.equal(P.poolInflight(), 0);
  }
  gate.setGateProfile("normal");
});

test("emptying the list hands queued requests back to your own connection", async () => {
  const a = await httpProxy("leaving"); use([a.url], { perProxy: 1 }); hold = 60;
  const all = Array.from({ length: 5 }, () => P.netFetch(site).then((r) => r.text()));
  await new Promise((r) => setTimeout(r, 20));
  P.configureProxies({ enabled: true, perProxy: 1, fallback: false, urls: [] });
  const got = await Promise.all(all);
  assert.ok(got.filter((g) => g === "via direct").length >= 4, got.join());
});

test("a clock put back does not switch off the slowing down, or rest a proxy for hours", async () => {
  const a = await httpProxy("clock"); use([a.url]);
  const real = Date.now;
  refuse.add("clock");
  await assert.rejects(gate.hcFetchHtml(site));
  P.allExits()[0]!.downUntil = real() + 20_000;
  Date.now = () => real() - 3_600_000;
  try {
    assert.ok(!P.allExits()[0]!.isDown());
    await assert.rejects(gate.hcFetchHtml(site));
    assert.ok(gate.hcGateStats().cooldownMs > 0, "a new refusal still sets a pause");
  } finally { Date.now = real; }
});

test("one allowance covers several requests", async () => {
  hang = true;
  P.configureProxies({ enabled: false, perProxy: 6, fallback: false, urls: [] });
  const allowance = { left: 150 }, t = Date.now();
  for (let i = 0; i < 3; i++) await assert.rejects(P.netFetch(site, {}, { allowance }));
  assert.ok(Date.now() - t < 400, `${Date.now() - t}ms`);
});

test("a proxy stays busy until the page has been read, and one nobody reads is given back", async () => {
  const slow = await listen(http.createServer((_q, r) => { r.write("a"); setTimeout(() => r.end("b"), 120); }));
  const a = await httpProxy("slowbody"); use([a.url], { perProxy: 2 });
  const url = `http://127.0.0.1:${slow}/`;
  let open = 0, most = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    const r = await P.netFetch(url); open++; most = Math.max(most, open);
    assert.equal(await r.text(), "ab"); assert.equal(r.url, url); open--;
  }));
  assert.ok(most <= 2, `${most} pages being read at once`);
  await P.netFetch(url, {}, { timeoutMs: 3000 }); assert.equal(P.poolInflight(), 1);
  await new Promise((r) => setTimeout(r, 300)); assert.equal(P.poolInflight(), 0);
  await (await P.netFetch(url)).body!.cancel(); assert.equal(P.poolInflight(), 0);
});

test("falling back to your own connection charges the time once", async () => {
  use([DEAD], { fallback: true }); restFor(120); hold = 200;
  const allowance = { left: 1000 };
  await (await P.netFetch(site, {}, { allowance })).text();
  assert.ok(allowance.left > 700, `${allowance.left} left`);
});
