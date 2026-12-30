// PROXY_MAX_CONCURRENCY bounds this computer's own sockets, so it has to hold when many requests start
// at the same moment too. In a file of its own because the ceiling is read once, at start.
process.env.PROXY_MAX_CONCURRENCY = "5";
process.env.HC_TRANSPORT = "http";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

const P = await import("./proxy.ts");
const gate = await import("./sources/hcGate.ts");
let now = 0, peak = 0;
const proxy = http.createServer();
proxy.on("connect", (_q, c) => { c.on("error", () => {}); now++; peak = Math.max(peak, now); setTimeout(() => { now--; c.destroy(); }, 40); });
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
after(() => { P.configureProxies({ enabled: false, perProxy: 6, fallback: false, urls: [] }); proxy.close(); });

test("requests that start together keep to the overall ceiling", async () => {
  const { port } = proxy.address() as AddressInfo;
  P.configureProxies({ enabled: true, perProxy: 6, fallback: false, urls: Array.from({ length: 10 }, (_, i) => `http://u${i}:p@127.0.0.1:${port}`) });
  await Promise.allSettled([...Array.from({ length: 30 }, () => gate.hcFetchHtml("https://hiring.example/x")), ...Array.from({ length: 10 }, () => P.netFetch("https://other.example/x"))]);
  assert.ok(peak > 1 && peak <= 5, `${peak} at once`);
  assert.equal(P.poolInflight(), 0);
});
