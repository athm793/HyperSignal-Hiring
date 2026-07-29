// Technology dictionary seeding + import. Primary source: the user's TheirStack CSV (local, gitignored)
// loaded once on first boot; the Settings import screen can later merge or replace the list. All parsing
// uses a real RFC-4180 CSV reader (some rows contain quoted commas), never a naive split.
import { readFileSync, existsSync } from "node:fs";
import { db } from "./db.ts";
import { rebuildTechIndex } from "./techDetect.ts";

const SEED_CSV = process.env.TECH_CSV ?? "data/theirstack-technologies.csv";

export interface TechRow { name: string; category?: string | null; aliases?: string[]; companies?: number; jobs?: number }

/** RFC-4180-ish CSV → rows of fields (handles quoted fields with embedded commas/quotes/newlines). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) { if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
// "534k" / "6.2M" → a number; plain ints pass through.
const parseCount = (s: string): number => {
  const t = (s ?? "").replace(/,/g, "").trim(); if (!t) return 0; // strip thousands separators first ("1,234")
  const m = t.match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/); if (!m) return Math.round(Number(t)) || 0;
  const n = parseFloat(m[1]!); const suf = m[2]!.toLowerCase();
  return Math.round(suf === "k" ? n * 1e3 : suf === "m" ? n * 1e6 : n);
};

// `aliases` was absent from the DO UPDATE list, so a MERGE import could never add one. Aliases are
// the whole reason to re-import — they are what makes "spring framework" resolve to Spring, and the
// detector treats a distinctive alias as unambiguous where the bare name is not. The import reported
// `imported: N` and success, and nothing changed. COALESCE, matching `category` on the line above, so
// a list that omits the column still cannot erase aliases that are already there.
//
// The counts deliberately only ever rise (MAX): a partial list must not zero the popularity of a
// technology it simply does not mention.
const insTech = db.prepare(
  `INSERT INTO technologies (name, canonical, category, aliases, companies_count, jobs_count) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(canonical) DO UPDATE SET name = excluded.name, category = COALESCE(excluded.category, category),
     aliases = COALESCE(excluded.aliases, aliases),
     companies_count = MAX(companies_count, excluded.companies_count), jobs_count = MAX(jobs_count, excluded.jobs_count)`);

/** Import technology rows (merge = add/update; replace = wipe first). Returns the imported count. */
export function importTechnologies(rows: TechRow[], mode: "merge" | "replace" = "merge"): number {
  db.exec("BEGIN");
  try {
    if (mode === "replace") { db.exec("DELETE FROM technologies"); db.exec("DELETE FROM job_technologies"); }
    let n = 0;
    for (const r of rows) {
      const name = (r.name ?? "").trim(); if (!name) continue;
      const canonical = name.toLowerCase();
      insTech.run(name, canonical, r.category ?? null, r.aliases?.length ? JSON.stringify(r.aliases) : null, r.companies ?? 0, r.jobs ?? 0);
      n++;
    }
    db.exec("COMMIT");
    rebuildTechIndex();
    return n;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/** Parse the TheirStack CSV (Technology, Category, Companies, Jobs columns) into rows. */
export function parseTheirStackCsv(text: string): TechRow[] {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0]!.map((h) => h.trim().toLowerCase());
  const ci = (name: string) => head.indexOf(name);
  const iName = ci("technology"), iCat = ci("category"), iCo = ci("companies"), iJobs = ci("jobs");
  if (iName < 0) return [];
  const out: TechRow[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!; const name = (cells[iName] ?? "").trim(); if (!name) continue;
    out.push({ name, category: iCat >= 0 ? (cells[iCat] ?? "").trim() || null : null,
      companies: iCo >= 0 ? parseCount(cells[iCo] ?? "") : 0, jobs: iJobs >= 0 ? parseCount(cells[iJobs] ?? "") : 0 });
  }
  return out;
}

/** Parse a user-supplied import: TheirStack CSV format OR a simple `name,category,alias1|alias2` / one-per-line list. */
export function parseImport(text: string): TechRow[] {
  const first = text.slice(0, 200).toLowerCase();
  if (first.includes("technology") && first.includes("category")) return parseTheirStackCsv(text);
  // simple format
  const out: TechRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim(); if (!t) continue;
    const [name, category, aliasStr] = t.split(",").map((s) => s.trim());
    if (!name || name.toLowerCase() === "name") continue;
    out.push({ name, category: category || null, aliases: aliasStr ? aliasStr.split("|").map((a) => a.trim()).filter(Boolean) : undefined });
  }
  return out;
}

/** On first boot, seed the technologies table from the local TheirStack CSV if it's empty. */
export function seedTechnologiesIfEmpty(): void {
  const count = (db.prepare("SELECT COUNT(*) c FROM technologies").get() as { c: number }).c;
  if (count > 0) { rebuildTechIndex(); return; }
  if (!existsSync(SEED_CSV)) { console.log(`[tech] no seed CSV at ${SEED_CSV} — technology detection idle until a list is imported`); return; }
  try {
    const rows = parseTheirStackCsv(readFileSync(SEED_CSV, "utf8"));
    const n = importTechnologies(rows, "replace");
    console.log(`[tech] seeded ${n} technologies from ${SEED_CSV}`);
  } catch (e) { console.warn(`[tech] seed failed: ${(e as Error).message}`); }
}
