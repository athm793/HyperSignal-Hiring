// Open the dashboard once the app is up ("open"), or ask the app to shut down ("stop"). The desktop
// launchers use this, so the address comes from .env in one place, read the way src/env.ts reads it.
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

function setting(name) {
  if (process.env[name] !== undefined) return process.env[name];
  let file = ""; try { file = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8"); } catch { /* there is none */ }
  for (const line of file.split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_]\w*)\s*=\s*(.*)$/);
    if (m?.[1] === name) return m[2].match(/^(["'])(.*)\1$/)?.[2] ?? m[2].replace(/\s+#.*$/, "");
  }
  return "";
}
const port = Number(setting("PORT").trim() || 4000) || 4000;
const given = setting("HOST").trim();
const host = given.includes(":") && !given.startsWith("[") ? `[${given}]` : given;
const base = `http://${!host || host === "0.0.0.0" || host === "[::]" ? "127.0.0.1" : host}:${port}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** What answers there: this app, some other program, a busy one that says nothing, or nobody. */
async function look() {
  try {
    const r = await fetch(base + "/api/ready", { signal: AbortSignal.timeout(10_000), redirect: "manual" });
    const d = await r.json().catch(() => null);
    return r.ok && typeof d?.ready === "boolean" && "shuttingDown" in d ? { app: true, pid: d.pid } : { other: true };
  } catch (e) { return e.name === "TimeoutError" ? { busy: true } : { nobody: true }; }
}

if (process.argv[2] === "open") {
  for (let i = 0; i < 60 && !(await look()).app; i++) await wait(500);
  const url = base.replace("127.0.0.1", "localhost");
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
} else if (process.argv[2] === "stop") {
  console.log(await stop());
} else {
  console.error("Use: node scripts/app.mjs open | stop"); process.exitCode = 1;
}

async function stop() {
  const is = await look();
  if (is.nobody) return "HyperSignal-Hiring was not running.";
  if (is.other) return `Another program is using ${base}, so nothing was stopped.`;
  if (is.busy) return "HyperSignal-Hiring is busy and did not answer. Try again in a minute.";
  await fetch(base + "/api/shutdown", { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => {});
  for (let i = 0; i < 60; i++) { await wait(500); if ((await look()).nobody) return "HyperSignal-Hiring stopped."; }
  if (!is.pid) return "HyperSignal-Hiring is still closing. Try again in a minute.";
  try { process.kill(is.pid, "SIGKILL"); } catch { /* it has just gone */ }
  return "HyperSignal-Hiring did not close by itself within 30 seconds, so it was ended.";
}
