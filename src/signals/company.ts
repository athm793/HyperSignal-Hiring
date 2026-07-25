// Domain → company-name resolution for name-keyed producers (SEC EDGAR, news, WARN, app stores).
// Order: the jobs DB's own knowledge (most-seen company name on that domain) → the homepage <title>
// → the domain stem. Cached in-memory per process (names don't churn mid-run).
import { db } from "../db.ts";
import { foldDiacritics } from "../geo.ts";
import { safeFetch } from "../safeFetch.ts";

const cache = new Map<string, string>();

const TITLE_JUNK = /\s*[|–—:·-]\s*(home|homepage|official site|welcome).*$/i;
function cleanTitle(t: string, domain: string): string {
  let s = t.replace(/\s+/g, " ").trim();
  // Titles are usually "Brand | Tagline" or "Tagline | Brand" — the brand can sit on EITHER side
  // (Datadog: "Cloud Monitoring as a Service | Datadog"). Prefer the side that matches the domain
  // stem; if neither matches, take the SHORTER side (brands are short, taglines are long).
  const parts = s.split(/\s*[|–—·]\s*/).map((p) => p.trim()).filter((p) => p.length >= 2);
  if (parts.length > 1) {
    const stem = domain.split(".")[0]!.replace(/[-_]/g, "").toLowerCase();
    const squash = (x: string) => x.replace(/[^a-z0-9]/gi, "").toLowerCase();
    s = parts.find((p) => squash(p).includes(stem) || stem.includes(squash(p)))
      ?? parts.slice().sort((a, b) => a.length - b.length)[0]!;
  }
  s = s.replace(TITLE_JUNK, "").trim();
  return s.length >= 2 && s.length <= 80 ? s : "";
}

// Grammatical particles that legitimately follow a company name with no space in Japanese, Chinese
// and Korean. Without these, every "楽天が…" headline is a miss; without the letter guard, "楽天" also
// matches "楽天モバイル" (a different company). Longest first so ROM/particle alternation is greedy.
// 的 is deliberately NOT here. In Chinese it is a possessive particle, but in Japanese it is a
// productive adjective suffix, so a 2-character Han name plus 的 is often just an ordinary word:
// companyNameMatches("楽天", "楽天的な予測が広がる") matched, and 楽天的 means "optimistic" — nothing
// to do with Rakuten. Per this function's own rule, a missed match is a quiet feed while a false
// match is a bogus sales signal. 和 / 與 / 与 ("and") stay: they genuinely follow a name in a list.
const CJK_PARTICLES = ["から", "まで", "では", "には", "とは", "が", "は", "を", "の", "に", "で", "と", "も", "や", "へ", "在", "和", "與", "与", "이", "가", "는", "은", "을", "를", "에", "와", "과", "의", "도"];
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HAN_KANA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL = /[\p{Script=Hangul}]/u;

/**
 * Defensible company-name match against free text (news headlines, PH titles) or another entity name.
 * The name must appear as a whole word/phrase — not a bare substring of a larger word — and be long
 * enough to be distinctive. Deliberately conservative: a missed match is a quiet feed; a false match
 * is a bogus sales signal.
 *
 * Latin/Cyrillic/Greek: boundaries are string-edge / whitespace / quotes / sentence punctuation, NOT
 * hyphens — which is what kills the classic false positives ("Box" in "Dropbox", "Ramp" in "on-ramp").
 * Accents are folded on BOTH sides, so "Société Générale" matches "Societe Generale" and vice versa.
 *
 * Han/Kana/Hangul: these scripts don't use spaces, so a whitespace boundary would match nothing. The
 * boundary becomes "not a letter or digit", widened by the particle list above — 楽天が matches,
 * 楽天モバイル does not. Their length floors are lower (2 Han / 3 Hangul) because a 2-character Han
 * name is as distinctive as a 4-letter Latin one.
 */
export function companyNameMatches(company: string, text: string): boolean {
  const raw = company.trim();
  if (!raw) return false;
  const cjk = HAN_KANA.test(raw), hangul = HANGUL.test(raw);
  const floor = cjk ? 2 : hangul ? 3 : 4;
  if ([...raw].length < floor) return false;

  if (cjk || hangul) {
    // No case folding (these scripts have no case) and no diacritic folding (it would mangle kana).
    const part = CJK_PARTICLES.map(reEsc).join("|");
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(raw)}(?![\\p{L}\\p{N}])|(?<![\\p{L}\\p{N}])${reEsc(raw)}(?=${part})`, "u");
    return re.test(text);
  }
  const c = foldDiacritics(raw).toLowerCase();
  if (c.length < floor) return false;
  return new RegExp(`(^|[\\s"'(\\[{])${reEsc(c)}($|[\\s"'.,;:!?)\\]}])`, "i")
    .test(foldDiacritics(text).toLowerCase());
}

export async function resolveCompanyName(domain: string): Promise<string> {
  const hit = cache.get(domain);
  if (hit) return hit;
  let name = "";
  // 1) our own jobs data — the most frequently-seen company string on this domain
  try {
    const r = db.prepare(
      "SELECT company, COUNT(*) c FROM raw_jobs WHERE domain = ? AND company IS NOT NULL AND company != '' GROUP BY company ORDER BY c DESC LIMIT 1",
    ).get(domain) as { company: string } | undefined;
    if (r?.company) name = r.company;
  } catch { /* fall through */ }
  // 2) homepage <title> (one polite fetch, 6s)
  if (!name) {
    try {
      // safeFetch, not fetch: this <title> becomes the company name shown in the UI, so a redirect
      // onto an internal host would surface a fragment of that host's page back to the user.
      const res = await safeFetch(`https://${domain}`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; HyperSignal/1.0)" },
        signal: AbortSignal.timeout(6000),
      });
      const html = (await res.text()).slice(0, 20000);
      const t = /<title[^>]*>([^<]{2,200})<\/title>/i.exec(html)?.[1];
      if (t) name = cleanTitle(t, domain);
    } catch { /* fall through */ }
  }
  // 3) domain stem ("acme-corp.io" → "Acme Corp")
  if (!name) {
    name = domain.split(".")[0]!.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  cache.set(domain, name);
  return name;
}
