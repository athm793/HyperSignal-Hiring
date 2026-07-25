// Signal-producer registry + the continuous-monitoring runner (Mode B).
// Mode A (one-off checks on an uploaded list) lives in src/signalCheck.ts and uses the same registry.
import { normalizeOrgDomain } from "../normalize.ts";
import { dbInsertSignal, dbSetDomainFlag } from "../db.ts";
import { velocityProducer } from "./velocity.ts";
import { dnsProducer } from "./dns.ts";
import { atsSwitchProducer } from "./atsSwitch.ts";
import { edgarProducer } from "./edgar.ts";
import { companiesHouseProducer } from "./companiesHouse.ts";
import { gdeltProducer } from "./gdelt.ts";
import { appPresenceProducer } from "./appPresence.ts";
import { techStackProducer } from "./techStack.ts";
import { subdomainsProducer } from "./subdomains.ts";
import { newsProducer } from "./news.ts";
import { warnProducer } from "./warn.ts";
import { launchesProducer } from "./launches.ts";
import { adActivityProducer } from "./adActivity.ts";
import { resolveCompanyName } from "./company.ts";
import type { SignalProducer } from "./types.ts";
import type { ClientConfig } from "../types.ts";

/** Every available producer, in UI display order. Keys are stored in client configs — never rename. */
export const SIGNAL_PRODUCERS: SignalProducer[] = [
  velocityProducer,
  dnsProducer,
  atsSwitchProducer,
  techStackProducer,
  subdomainsProducer,
  edgarProducer,
  companiesHouseProducer,
  appPresenceProducer,
  newsProducer,
  gdeltProducer,
  warnProducer,
  launchesProducer,
  adActivityProducer,
];

export const producerByKey = (key: string): SignalProducer | undefined => SIGNAL_PRODUCERS.find((p) => p.key === key);

/** Run a watchlist's enabled producers over its domains, recording NEW signals attributed to the
 *  client. Serial per domain with an event-loop yield between domains (producers are DB/CPU work;
 *  the fetch-heavy ones bound their own network concurrency internally). Returns new-signal count. */
export async function runClientSignals(client: ClientConfig): Promise<number> {
  const keys = (client.signals ?? []).filter((k) => producerByKey(k));
  const domains = (client.search?.orgDomains ?? []).map((d) => normalizeOrgDomain(String(d ?? ""))).filter(Boolean);
  if (!keys.length || !domains.length) return 0;
  let fresh = 0;
  const needsCompany = keys.some((k) => producerByKey(k)!.needsCompany);
  for (const domain of domains) {
    // Resolve the company name once per domain, only when a name-keyed producer is enabled.
    let company: string | null = null;
    if (needsCompany) { try { company = await resolveCompanyName(domain); } catch { /* stem fallback inside */ } }
    // Producers run CONCURRENTLY for a domain, exactly as checkDomainNow does — this scheduled path
    // used to await them one after another, so it paid the SUM of their network latencies where the
    // interactive path pays the MAX. The declared per-producer timeouts add up to ~176s per domain
    // plus a Playwright page, which a 50-domain watchlist cannot fit into an hourly schedule. Each
    // producer already bounds its own network concurrency, which is the invariant checkDomainNow
    // relies on. Results are applied after the fan-out so the DB writes stay serial and ordered.
    const results = await Promise.all(keys.map(async (key) => {
      try { return { key, out: await producerByKey(key)!.check(domain, { company }) }; }
      catch (e) {
        console.warn(`[signals] ${key}@${domain} failed: ${(e as Error).message}`); // fail-soft
        return null;
      }
    }));
    for (const r of results) {
      if (!r) continue;
      const { signals, flag } = r.out;
      if (flag) dbSetDomainFlag(domain, r.key, flag.hit, flag.summary); // current-state flag for filtering
      for (const s of signals) {
        if (dbInsertSignal({
          dedupKey: s.dedupKey, domain, company: s.company ?? null, type: s.type, title: s.title,
          detail: s.detail, url: s.url ?? null, client: client.name, observedAt: s.observedAt ?? null,
        })) fresh++;
      }
    }
    await new Promise((r) => setImmediate(r)); // don't starve the dashboard between domains
  }
  if (fresh) console.log(`[signals] ${client.name}: ${fresh} new signal(s) across ${domains.length} domain(s)`);
  return fresh;
}

/** On-demand check of ONE domain across the given producers (default: all). Runs synchronously, returns
 *  per-producer facts + the current-state flag, and persists flags + any new signals — so a "Check
 *  signals" button from a job/company view both shows results now and populates the filters. */
export async function checkDomainNow(rawDomain: string, keys?: string[], opts: { adCountry?: string } = {}): Promise<{
  domain: string; company: string | null;
  results: Array<{ key: string; label: string; facts: Record<string, string>; hit: boolean | null; summary: string | null; error?: string }>;
}> {
  const domain = normalizeOrgDomain(String(rawDomain ?? ""));
  if (!domain) throw new Error("no valid domain");
  const producers = (keys?.length ? keys.map((k) => producerByKey(k)).filter(Boolean) as SignalProducer[] : SIGNAL_PRODUCERS);
  let company: string | null = null;
  if (producers.some((p) => p.needsCompany)) { try { company = await resolveCompanyName(domain); } catch { /* stem fallback */ } }
  // Run producers concurrently (each bounds its own network internally) so an on-demand check is bounded
  // by the slowest single producer, not their sum. Order preserved by the map.
  const results = await Promise.all(producers.map(async (p) => {
    try {
      // Flags only — deliberately NOT persisting feed signals. An ad-hoc check has no client/check
      // attribution, so inserting its diffs (with the raw dedup_key) would create client=NULL rows that
      // ON CONFLICT-block a later watchlist delivery of the same event. The drawer surfaces the current
      // state via `facts`; monitoring + saved checks own the attributed feed.
      const { facts, flag } = await p.check(domain, { company, readonly: true, adCountry: opts.adCountry });
      if (flag) dbSetDomainFlag(domain, p.key, flag.hit, flag.summary);
      return { key: p.key, label: p.label, facts, hit: flag ? flag.hit : null as boolean | null, summary: flag?.summary ?? null as string | null };
    } catch (e) {
      return { key: p.key, label: p.label, facts: {} as Record<string, string>, hit: null as boolean | null, summary: null as string | null, error: (e as Error).message.slice(0, 80) };
    }
  }));
  return { domain, company, results };
}
