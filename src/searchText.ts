// How the search box and the "matches words" rule read what was typed. One reader for both, so a
// monitor's rule and the same words typed into the search box mean the same thing:
//   • words next to each other must all appear        account executive
//   • OR separates alternatives                       sales OR marketing
//   • NOT rules out the one word (or phrase) after it  engineer NOT intern
//   • "quoted words" must appear side by side
//   • a trailing * matches any ending                 develop*
// web/app.js carries a copy (searchHit) for results held only in the browser; searchText.test.ts runs
// both over the same cases.

export interface SearchTerm { words: string[]; prefix: boolean }
export interface SearchGroup { must: SearchTerm[]; not: SearchTerm[] }

const wordsOf = (s: string): string[] => s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];

/** What was typed, as alternatives. Empty when it holds no word at all ("&&&"). */
export function parseSearch(input: unknown): SearchGroup[] {
  const groups: SearchGroup[] = [{ must: [], not: [] }];
  let negate = false;
  for (const tok of String(input ?? "").match(/"[^"]*"\*?|\S+/g) ?? []) {
    const op = tok.toUpperCase();
    if (op === "OR") { groups.push({ must: [], not: [] }); negate = false; continue; }
    if (op === "AND") continue;                 // the default anyway
    if (op === "NOT") { negate = true; continue; }
    const words = wordsOf(tok);
    if (!words.length) continue;
    const g = groups[groups.length - 1]!;
    (negate ? g.not : g.must).push({ words, prefix: tok.endsWith("*") });
    negate = false;
  }
  return groups.filter((g) => g.must.length || g.not.length);
}

// Enough of the index's own stemming that "engineers" finds "engineer" here too.
const stem = (w: string): string => {
  const s = w.replace(/(?:ings?|ers?|ed|es|s)$/, "");
  return s.length >= 4 ? s : w.length > 3 ? w.replace(/s$/, "") : w;
};
function has(hay: string[], t: SearchTerm): boolean {
  const last = t.words.length - 1;
  const same = (a: string, b: string, i: number) => (t.prefix && i === last ? a.startsWith(b) : a === b || stem(a) === stem(b));
  for (let i = 0; i + last < hay.length; i++) if (t.words.every((w, k) => same(hay[i + k]!, w, k))) return true;
  return false;
}

/** Does this text satisfy the search? A search with no words in it finds nothing. */
export function searchHit(text: unknown, input: unknown): boolean {
  const hay = wordsOf(String(text ?? ""));
  return parseSearch(input).some((g) => g.must.every((t) => has(hay, t)) && !g.not.some((t) => has(hay, t)));
}

const fts = (t: SearchTerm): string => `"${t.words.join(" ")}"${t.prefix ? "*" : ""}`;

/** The same search as a condition on the full-text index, or null when it holds no words. Every word
 *  is quoted, so nothing typed can be read as index syntax. */
export function searchSql(input: unknown, column: string | undefined, out: { push(v: string): unknown }): string | null {
  const groups = parseSearch(input);
  if (!groups.length) return null;
  const inIndex = (q: string, not = false) => {
    out.push(column ? `${column} : (${q})` : q);
    return `j.id ${not ? "NOT " : ""}IN (SELECT job_id FROM jobs_fts WHERE jobs_fts MATCH ?)`;
  };
  return "(" + groups.map((g) => {
    const no = g.not.map(fts).join(" OR ");
    if (!g.must.length) return inIndex(no, true);   // the index cannot answer "everything except"
    const yes = g.must.map(fts).join(" AND ");
    return inIndex(no ? `(${yes}) NOT (${no})` : yes);
  }).join(" OR ") + ")";
}
