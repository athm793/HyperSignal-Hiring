import { createHash } from "node:crypto";
import type { RawJob } from "./types.ts";

export function jobId(source: string, externalId: string): string {
  return createHash("sha1").update(`${source}:${externalId}`).digest("hex");
}

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS",
  kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA",
  michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT",
  nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX",
  utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY",
};
const ABBRS = new Set(Object.values(US_STATES));

/** Best-effort 2-letter US state from a free-text location. */
export function deriveState(location: string | null): string | null {
  if (!location) return null;
  const m = location.match(/\b([A-Z]{2})\b/);
  if (m && ABBRS.has(m[1]!)) return m[1]!;
  const low = location.toLowerCase();
  for (const [name, abbr] of Object.entries(US_STATES)) {
    if (low.includes(name)) return abbr;
  }
  return null;
}

export function looksRemote(...fields: (string | null | undefined)[]): boolean {
  return fields.some((f) => f && /\bremote\b|work from home|wfh|anywhere/i.test(f));
}

/** Build a normalized RawJob, filling id/state/remote consistently. */
export function makeJob(input: {
  source: string; externalId: string; title: string;
  company?: string | null; location?: string | null;
  url: string; postedAt?: string | null; remote?: boolean; raw?: unknown;
}): RawJob {
  const location = input.location ?? null;
  return {
    id: jobId(input.source, input.externalId),
    source: input.source,
    externalId: input.externalId,
    title: (input.title ?? "").trim(),
    company: input.company?.trim() || null,
    location,
    state: deriveState(location),
    remote: input.remote ?? looksRemote(location, input.title),
    url: input.url,
    postedAt: input.postedAt ?? null,
    raw: input.raw ?? null,
  };
}
