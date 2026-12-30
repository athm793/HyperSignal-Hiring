// How the search box and the "matches words" rule read what was typed. One reader for both, so a
// monitor's rule and the same words typed into the search box mean the same thing:
//   • words next to each other must all appear        account executive
//   • OR separates alternatives                       sales OR marketing
//   • NOT rules out the one word (or phrase) after it  engineer NOT intern
//   • "quoted words" must appear side by side
//   • a trailing * matches any ending                 develop*
// web/app.js carries a copy (searchHit) for results held only in the browser; searchText.test.ts runs
// both over the same cases.

export interface SearchTerm { words: string[]; prefix: boolean; /** As typed, for the index, which folds accents its own way. */ typed: string }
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
    (negate ? g.not : g.must).push({ words, prefix: tok.endsWith("*"), typed: (tok.normalize("NFC").match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).join(" ") });
    negate = false;
  }
  return groups.filter((g) => g.must.length || g.not.length);
}

// The Porter stemmer, which is what the index uses, so "executives" finds "executive" here too.
const V = "[aeiouy]", C = "[^aeiou]", CC = `${C}[^aeiouy]*`, VV = `${V}[aeiou]*`;
const M0 = new RegExp(`^(${CC})?${VV}${CC}`), M1 = new RegExp(`^(${CC})?${VV}${CC}(${VV})?$`), M2 = new RegExp(`^(${CC})?${VV}${CC}${VV}${CC}`);
const HAS_V = new RegExp(`^(${CC})?${V}`), CVC = new RegExp(`^${CC}${V}[^aeiouwxy]$`);
const STEP2: Record<string, string> = { ational: "ate", tional: "tion", enci: "ence", anci: "ance", izer: "ize", bli: "ble", alli: "al", entli: "ent", eli: "e", ousli: "ous", ization: "ize", ation: "ate", ator: "ate", alism: "al", iveness: "ive", fulness: "ful", ousness: "ous", aliti: "al", iviti: "ive", biliti: "ble", logi: "log" };
const STEP3: Record<string, string> = { icate: "ic", ative: "", alize: "al", iciti: "ic", ical: "ic", ful: "", ness: "" };
export function stem(w: string): string {
  if (w.length < 3 || !/^[a-z]+$/.test(w)) return w;
  let m: RegExpExecArray | null;
  const y = w[0] === "y"; if (y) w = "Y" + w.slice(1);
  if ((m = /^(.+?)(ss|i)es$/.exec(w)) || (m = /^(.+?)([^s])s$/.exec(w))) w = m[1]! + m[2];
  if ((m = /^(.+?)eed$/.exec(w))) { if (M0.test(m[1]!)) w = w.slice(0, -1); }
  else if ((m = /^(.+?)(ed|ing)$/.exec(w)) && HAS_V.test(m[1]!)) {
    w = m[1]!;
    if (/(at|bl|iz)$/.test(w)) w += "e";
    else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
    else if (CVC.test(w)) w += "e";
  }
  if ((m = /^(.+?)y$/.exec(w)) && HAS_V.test(m[1]!)) w = m[1] + "i";
  if ((m = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/.exec(w)) && M0.test(m[1]!)) w = m[1]! + STEP2[m[2]!];
  if ((m = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/.exec(w)) && M0.test(m[1]!)) w = m[1]! + STEP3[m[2]!];
  if ((m = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/.exec(w)) || (m = /^(.+?[st])(ion)$/.exec(w))) { if (M2.test(m[1]!)) w = m[1]!; }
  if ((m = /^(.+?)e$/.exec(w)) && (M2.test(m[1]!) || (M1.test(m[1]!) && !CVC.test(m[1]!)))) w = m[1]!;
  if (/ll$/.test(w) && M2.test(w)) w = w.slice(0, -1);
  return y ? "y" + w.slice(1) : w;
}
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

const fts = (t: SearchTerm): string => `"${t.typed}"${t.prefix ? "*" : ""}`;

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
