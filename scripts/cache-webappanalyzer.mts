// Fetch the webappanalyzer (Wappalyzer fork) technology list ONCE and cache it to disk as
// data/webappanalyzer.json (normalized [{name, category}] rows). Free + public GitHub raw, no key.
//
//   npx tsx scripts/cache-webappanalyzer.mts      (or: npm run cache:webappanalyzer)
//
// The cached file lets the isolated test launcher (start-test.mjs) merge webappanalyzer instantly and
// offline on every boot, so the test dictionary matches the real DB's count (~29k) with no network wait.
// Re-run this whenever you want to refresh the cache from upstream.
import { writeFileSync } from "node:fs";

const BASE = "https://raw.githubusercontent.com/enthec/webappanalyzer/main/src";
const LETTERS = ["_", ..."abcdefghijklmnopqrstuvwxyz".split("")];
const OUT = "data/webappanalyzer.json";

async function getJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) { console.warn(`  skip ${url.split("/").pop()} — HTTP ${r.status}`); return null; }
    return await r.json() as Record<string, unknown>;
  } catch (e) { console.warn(`  skip ${url.split("/").pop()} — ${(e as Error).message}`); return null; }
}

const cats = await getJson(`${BASE}/categories.json`);
if (!cats) { console.error("could not fetch categories.json — aborting"); process.exit(1); }
const catName = (id: number): string | null => (cats[String(id)] as { name?: string })?.name ?? null;

const rows: Array<{ name: string; category: string | null }> = [];
for (const L of LETTERS) {
  const obj = await getJson(`${BASE}/technologies/${L}.json`);
  if (!obj) continue;
  for (const [name, def] of Object.entries(obj)) {
    const cats0 = (def as { cats?: number[] })?.cats;
    const category = Array.isArray(cats0) && cats0.length ? catName(cats0[0]!) : null;
    if (name && name.trim()) rows.push({ name: name.trim(), category });
  }
  console.log(`  ${L}.json → ${Object.keys(obj).length} technologies`);
}
if (!rows.length) { console.error("no technologies fetched — aborting (nothing cached)"); process.exit(1); }

writeFileSync(OUT, JSON.stringify(rows));
console.log(`cached ${rows.length} webappanalyzer technologies → ${OUT}`);
process.exit(0);
