// Signal-producer registry + the continuous-monitoring runner (Mode B).
// Mode A (one-off checks on an uploaded list) lives in src/signalCheck.ts and uses the same registry.
import { normalizeOrgDomain } from "../normalize.ts";
import { dbInsertSignal, dbSetDomainFlag } from "../db.ts";
import { velocityProducer } from "./velocity.ts";
import { dnsProducer } from "./dns.ts";
import { atsSwitchProducer } from "./atsSwitch.ts";
import { edgarProducer } from "./edgar.ts";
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
  appPresenceProducer,
  newsProducer,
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
    for (const key of keys) {
      const producer = producerByKey(key)!;
      try {
        const { signals, flag } = await producer.check(domain, { company });
        if (flag) dbSetDomainFlag(domain, key, flag.hit, flag.summary); // current-state flag for filtering
        for (const s of signals) {
          if (dbInsertSignal({
            dedupKey: s.dedupKey, domain, company: s.company ?? null, type: s.type, title: s.title,
            detail: s.detail, url: s.url ?? null, client: client.name, observedAt: s.observedAt ?? null,
          })) fresh++;
        }
      } catch (e) {
        console.warn(`[signals] ${key}@${domain} failed: ${(e as Error).message}`); // fail-soft, next domain
      }
    }
    await new Promise((r) => setImmediate(r)); // don't starve the dashboard between domains
  }
  if (fresh) console.log(`[signals] ${client.name}: ${fresh} new signal(s) across ${domains.length} domain(s)`);
  return fresh;
}
