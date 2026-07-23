// Technology detection — scans a job's title + description against a dictionary of ~24k technologies
// (the user's TheirStack list + webappanalyzer) and records which ones it mentions. Free, local,
// millisecond-fast per job via an n-gram lookup (word-boundary correct by construction: we match on
// whole-word windows, so "java" never matches inside "javascript", and "R"/"Go" only match standalone).
import { db } from "./db.ts";

interface TechEntry { id: number; names: string[] }

// Two lookup maps, rebuilt whenever the dictionary changes:
//   longMap  — lowercased name → tech id, for names ≥3 chars or with symbols (the vast majority).
//   shortMap — EXACT-case name → tech id, for ≤2-char alphabetic names (R, Go, C…), which need the
//              original casing to avoid false positives on lowercased prose.
let longMap = new Map<string, number>();
let shortMap = new Map<string, number>();
let maxWords = 1;          // longest tech name in words (bounds the n-gram window)
let ready = false;

const isShortAlpha = (s: string) => s.length <= 2 && /^[A-Za-z]+$/.test(s);

/** (Re)build the detection maps from the technologies table. Call after import + at boot. */
export function rebuildTechIndex(): void {
  longMap = new Map(); shortMap = new Map(); maxWords = 1;
  const rows = db.prepare("SELECT id, name, aliases FROM technologies").all() as Array<{ id: number; name: string; aliases: string | null }>;
  for (const r of rows) {
    let names: string[] = [r.name];
    if (r.aliases) { try { const a = JSON.parse(r.aliases); if (Array.isArray(a)) names = names.concat(a.filter((x) => typeof x === "string")); } catch { /* ignore */ } }
    for (const raw of names) {
      const n = raw.trim(); if (!n) continue;
      if (isShortAlpha(n)) { shortMap.set(n, r.id); continue; } // exact-case short names
      const low = n.toLowerCase();
      if (!longMap.has(low)) longMap.set(low, r.id);
      const wc = low.split(/\s+/).length; if (wc > maxWords) maxWords = wc;
    }
  }
  ready = rows.length > 0;
  console.log(`[tech] index built — ${rows.length} technologies (${longMap.size} names, ${shortMap.size} short, up to ${maxWords} words)`);
}

export const techReady = () => ready;

// Split text into words: keep letters/numbers and the in-token symbols tech names use (+ # . -).
const tokenize = (text: string): string[] => (text.match(/[A-Za-z0-9][A-Za-z0-9+#.\-]*/g) ?? []);

/** Detect technology ids mentioned in a text (title + description). Returns a de-duplicated id set. */
export function detectTechIds(text: string): Set<number> {
  const found = new Set<number>();
  if (!ready || !text) return found;
  const tokens = tokenize(text);
  const lower = tokens.map((t) => t.toLowerCase());
  for (let i = 0; i < tokens.length; i++) {
    // short exact-case names: match the raw token standalone
    const sid = shortMap.get(tokens[i]!); if (sid) found.add(sid);
    // n-gram windows of 1..maxWords lowercased words
    let gram = "";
    for (let w = 0; w < maxWords && i + w < lower.length; w++) {
      gram = w === 0 ? lower[i]! : gram + " " + lower[i + w]!;
      const id = longMap.get(gram); if (id) found.add(id);
    }
  }
  return found;
}

const delJobTech = db.prepare("DELETE FROM job_technologies WHERE job_id = ?");
const insJobTech = db.prepare("INSERT OR IGNORE INTO job_technologies (job_id, tech_id) VALUES (?, ?)");
/** Detect + persist a job's technologies (replaces any prior set for that job). */
export function tagJobTech(jobId: string, text: string): number {
  if (!ready) return 0;
  const ids = detectTechIds(text);
  delJobTech.run(jobId);
  for (const id of ids) insJobTech.run(jobId, id);
  return ids.size;
}

/** One-time (or post-import) backfill: detect technologies for every stored job. Transactional. */
export function backfillTech(): number {
  if (!ready) return 0;
  const rows = db.prepare("SELECT id, title, description FROM raw_jobs").all() as Array<{ id: string; title: string; description: string | null }>;
  let tagged = 0;
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM job_technologies");
    for (const r of rows) { const n = tagJobTech(r.id, `${r.title} ${r.description ?? ""}`); if (n) tagged++; }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`[tech] backfill tagged ${tagged}/${rows.length} job(s)`);
  return tagged;
}
