// Storing what a check found, once for EVERY monitor that watches the company.
//
// A company is read once however many monitors watch it, and the reading that shows a change also uses
// it up: the next one has nothing left to compare. So whoever scanned first got the signal and the
// other monitors, with their own feeds and webhooks, never heard of it.
import { dbInsertSignal, dbHasSignal } from "../db.ts";
import { normalizeOrgDomain } from "../normalize.ts";
import type { ClientConfig } from "../types.ts";
import type { SignalDraft } from "./types.ts";

let monitors: (() => ClientConfig[]) | null = null;
export function setSignalMonitors(get: (() => ClientConfig[]) | null): void { monitors = get; }

// The watched domains of each monitor, worked out once per settings object: this runs per company.
/** The monitor as it is now: a scan takes minutes, and it may have been edited, switched off or deleted since. */
export const currentMonitor = (c: ClientConfig): ClientConfig | undefined => monitors ? monitors().find((m) => m.name === c.name) : c;

const watched = new WeakMap<ClientConfig, Set<string>>();
function watches(c: ClientConfig, domain: string, producer: string): boolean {
  if (c.active === false || !c.signals?.includes(producer)) return false;
  let set = watched.get(c);
  if (!set) { set = new Set((c.search?.orgDomains ?? []).map((d) => normalizeOrgDomain(String(d ?? "")))); watched.set(c, set); }
  return set.has(domain);
}

/** Store the signals for `asked` and every other monitor watching this company with this check on.
 *  Returns how many are new for `asked`, and which monitors received any. */
export function recordSignals(asked: string | null, domain: string, producer: string, signals: SignalDraft[]): { fresh: number; told: Set<string> } {
  const told = new Set<string>();
  let fresh = 0;
  if (!signals.length) return { fresh, told };
  const others = (monitors?.() ?? []).filter((c) => c.name !== asked && watches(c, domain, producer)).map((c) => c.name);
  // Looked up before anything is stored, so that one of several does not count as another.
  const known = (client: string | null, s: SignalDraft) => dbHasSignal(client, domain, [s.dedupKey, ...(s.otherKeys ?? [])], s.several);
  const todo = [asked, ...others].flatMap((client) => signals.filter((s) => !known(client, s)).map((s) => ({ client, s })));
  for (const { client, s } of todo) {
    if (dbHasSignal(client, domain, [s.dedupKey])) continue;   // twice in one list
    const row = {
      dedupKey: s.dedupKey, domain, company: s.company ?? null, type: s.type, title: s.title,
      detail: s.detail, url: s.url ?? null, client, observedAt: s.observedAt ?? null,
    };
    // The plain key goes to the first monitor, the others add their name to it.
    if (dbInsertSignal(row) || (client && dbInsertSignal({ ...row, dedupKey: `${s.dedupKey}|${client}` }))) {
      if (client === asked) fresh++;
      if (client) told.add(client);
    }
  }
  return { fresh, told };
}
