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
let idToCanonical = new Map<number, string>(); // tech id → canonical lowercased name (for name-based detection)
let maxWords = 1;          // longest tech name in words (bounds the n-gram window)
let ready = false;

const isShortAlpha = (s: string) => s.length <= 2 && /^[A-Za-z]+$/.test(s);

/** (Re)build the detection maps from the technologies table. Call after import + at boot. */
export function rebuildTechIndex(): void {
  longMap = new Map(); shortMap = new Map(); idToCanonical = new Map(); maxWords = 1;
  const rows = db.prepare("SELECT id, name, aliases FROM technologies").all() as Array<{ id: number; name: string; aliases: string | null }>;
  for (const r of rows) {
    idToCanonical.set(r.id, r.name.trim().toLowerCase());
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

// Tokenizer: maximal runs of the chars tech names use (letters, digits, + # . -). It KEEPS internal
// and edge punctuation ("C++", "C#", "Node.js", ".NET") so leading-symbol names survive; we then try a
// leading/trailing-stripped candidate so a name at the end of a sentence ("…React.") still resolves.
const TOKEN_RE = /[A-Za-z0-9+#.\-]*[A-Za-z0-9][A-Za-z0-9+#.\-]*/g; // must contain ≥1 alphanumeric
// Strip only TRAILING "." and "-" (never internal, never leading, never the C++/C# trailing +/#). Used
// as a SECONDARY candidate — raw is tried first, so "c++"/"c#" match on their exact key; keeping the
// leading dot means ".NET" and ".NET." both resolve, while "React." → "react" still gets stripped.
const stripEdges = (s: string): string => s.replace(/[.\-]+$/, "");

/** Detect technology ids mentioned in a text (title + description). Returns a de-duplicated id set. */
export function detectTechIds(text: string): Set<number> {
  const found = new Set<number>();
  if (!ready || !text) return found;
  // Capture tokens WITH positions so short-name matches can inspect their neighbours in the raw text.
  const raws: string[] = []; const starts: number[] = [];
  for (const m of text.matchAll(TOKEN_RE)) { raws.push(m[0]); starts.push(m.index!); }
  const lower = raws.map((t) => t.toLowerCase());
  const core = lower.map(stripEdges); // leading/trailing "."/"-" removed, internal kept
  for (let i = 0; i < raws.length; i++) {
    // Short exact-case names (R, Go, C…): match the raw token (trailing "."/"-" trimmed for "Go.").
    const shortTok = raws[i]!.replace(/[.\-]+$/, "");
    const sid = shortMap.get(shortTok);
    if (sid) {
      // Guard the biggest false-positive source: a short name split off an abbreviation by & or /
      // ("R&D" → "R", "A/B" → "A"). If the token is immediately flanked by & or /, it's not the tech.
      const before = text[starts[i]! - 1]; const after = text[starts[i]! + raws[i]!.length];
      if (before !== "&" && before !== "/" && after !== "&" && after !== "/") found.add(sid);
    }
    // n-gram windows of 1..maxWords words. Try the raw-joined gram (keeps ".net"/"c++"), and — only when
    // it differs — the edge-stripped gram (catches "react." → "react"), so both recall paths are covered.
    let gramRaw = "", gramCore = "";
    for (let w = 0; w < maxWords && i + w < lower.length; w++) {
      gramRaw = w === 0 ? lower[i]! : gramRaw + " " + lower[i + w]!;
      gramCore = w === 0 ? core[i]! : gramCore + " " + core[i + w]!;
      const id = longMap.get(gramRaw); if (id) found.add(id);
      if (gramCore !== gramRaw) { const id2 = longMap.get(gramCore); if (id2) found.add(id2); }
    }
  }
  return found;
}

/** Detect technologies in a text and return their canonical lowercased NAMES (for the matcher's
 *  monitor-time technology gate — lets a search/watchlist require any of a set of technologies). */
export function detectedTechNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const id of detectTechIds(text)) { const n = idToCanonical.get(id); if (n) names.add(n); }
  return names;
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

/** One-time (or post-import) backfill: detect technologies for every stored job. Transactional.
 *  Reads in rowid-ordered BATCHES so memory stays bounded even at hundreds of thousands of jobs with
 *  long descriptions (loading all rows at once would OOM a large DB). */
export function backfillTech(): number {
  if (!ready) return 0;
  const total = (db.prepare("SELECT COUNT(*) c FROM raw_jobs").get() as { c: number }).c;
  const page = db.prepare("SELECT rowid AS rid, id, title, description FROM raw_jobs WHERE rowid > ? ORDER BY rowid LIMIT ?");
  const BATCH = 5000;
  let tagged = 0, seen = 0, cursor = 0;
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM job_technologies");
    for (;;) {
      const rows = page.all(cursor, BATCH) as Array<{ rid: number; id: string; title: string; description: string | null }>;
      if (!rows.length) break;
      for (const r of rows) { const n = tagJobTech(r.id, `${r.title} ${r.description ?? ""}`); if (n) tagged++; cursor = r.rid; seen++; }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`[tech] backfill tagged ${tagged}/${seen} job(s)${seen !== total ? ` (of ${total})` : ""}`);
  return tagged;
}
