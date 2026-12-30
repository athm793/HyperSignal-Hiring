// Loads and saves the proxy list. Kept out of AppSettings on purpose: that object is returned by
// GET /api/settings, and proxy URLs contain passwords.
import { dbGetSetting, dbSetSetting } from "./db.ts";
import { configureProxies, proxyConfig, DEFAULT_PER_PROXY, MAX_PROXIES, type ProxyConfig } from "./proxy.ts";

const KEY = "proxies";

export function loadProxies(): void {
  let saved: Partial<ProxyConfig> = {};
  try { saved = JSON.parse(dbGetSetting(KEY) ?? "{}") ?? {}; }
  catch { console.warn("[proxy] the saved proxy list could not be read; starting with none"); }
  configureProxies({
    enabled: saved.enabled === true,
    perProxy: Number(saved.perProxy) || DEFAULT_PER_PROXY,
    fallback: saved.fallback === true,
    urls: Array.isArray(saved.urls) ? saved.urls.filter((u): u is string => typeof u === "string").slice(0, MAX_PROXIES) : [],
  });
}

export function saveProxies(change: Partial<ProxyConfig>): void {
  configureProxies({ ...proxyConfig(), ...change });
  dbSetSetting(KEY, JSON.stringify(proxyConfig()));
}
