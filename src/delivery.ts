import { randomUUID } from "node:crypto";
import { getUndelivered, markMatchDelivered, getUndeliveredSignals, markSignalDelivered, dbGetSettings } from "./db.ts";
import type { ClientConfig } from "./types.ts";

/** True when a client should be delivered the moment new matches land (default). */
export function isRealtime(client: ClientConfig): boolean {
  return (client.delivery?.mode ?? "realtime") === "realtime";
}

/** Shape one DB row into a webhook signal. Carries the rich hiring.cafe facets we capture (salary,
 *  seniority, company firmographics, status, domain) so downstream gets a real hiring signal, not
 *  just a title+url. Enrichment fields are null for non-hiring.cafe (Craigslist/SimplyHired) jobs.
 *  `first_seen_at` is always present (reliable) since `posted_at` can be null for some sources. */
function toSignal(r: Record<string, unknown>) {
  let raw: Record<string, unknown> = {};
  try { const p = r.raw ? JSON.parse(String(r.raw)) : null; if (p && typeof p === "object") raw = p as Record<string, unknown>; } catch { /* non-JSON / "null" → keep {} */ }
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  const compensation = (raw.comp_min != null || raw.comp_max != null)
    ? { min: num(raw.comp_min), max: num(raw.comp_max), currency: (raw.currency as string) ?? "USD", period: "yearly" }
    : null;
  return {
    id: r.id, title: r.title,
    company: r.company,
    company_domain: (r.domain as string) || null,   // employer's own domain when resolvable
    location: r.location, state: r.state, remote: !!r.remote,
    status: (r.status as string) ?? "open",         // open | closed
    url: r.url,                                      // real apply URL
    // hcorg (deterministic /org/<domain> scan) is hiring.cafe data — present it as such; the
    // match_reason ("corporate · org") is what flags an org-sourced signal.
    source: (() => { const s = String(r.source ?? "").split(":")[0]; return s === "hcorg" ? "hiringcafe" : s; })(),
    posted_at: r.posted_at ?? null,                 // when the employer posted it (may be null)
    first_seen_at: r.seen_at ?? null,               // when we first ingested it (always set)
    match_reason: r.matchReason,
    // Full scraped JD — present for org/watchlist + account-check matches (the /org/ path captures the
    // detail URL). Keyword searches can't be JD-scraped (virtualized list), so they fall back to the
    // free structured summaries below, which ship for every hiring.cafe job at no extra fetch.
    description: (raw.description as string) ?? null,
    requirements_summary: raw.requirements_summary ?? null,
    role_activities: raw.role_activities ?? null,
    // hiring.cafe enrichment (null for local sources)
    seniority: raw.seniority ?? null,
    years_experience_min: num(raw.yoe),
    job_category: raw.job_category ?? null,
    commitment: raw.commitment ?? null,
    workplace_type: raw.workplace_type ?? null,
    visa_sponsorship: raw.visa_sponsorship ?? null,
    security_clearance: raw.security_clearance ?? null,
    compensation,
    company_info: {
      industry: raw.industry ?? null,
      employees: raw.employees ?? null,
      founded: raw.founded ?? null,
      org_type: raw.org_type ?? null,
      funding_type: raw.funding_type ?? null,
      funding_year: raw.funding_year ?? null,
    },
  };
}

/**
 * POST undelivered matches for a client to its webhook, in batches so a backlog never fires
 * one giant payload. Each batch carries headers identifying the event/client/batch, and is
 * only marked delivered on a 2xx. On any failure we stop and leave the rest for next cycle.
 */
export async function deliver(client: ClientConfig): Promise<number> {
  const webhook = client.delivery?.webhook_url?.trim();
  const rows = getUndelivered(client.name);
  if (!rows.length) return 0;

  if (!webhook) {
    // No webhook configured: mark delivered so the dashboard is the sole sink.
    for (const r of rows) markMatchDelivered(Number(r.match_id));
    return 0;
  }

  const { webhookBatchSize } = dbGetSettings();
  const size = webhookBatchSize > 0 ? webhookBatchSize : rows.length;
  const batches: (typeof rows)[] = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  const deliveryId = randomUUID();
  let sent = 0;

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b]!;
    const signals = batch.map(toSignal);
    try {
      const res = await fetch(webhook, {
        method: "POST",
        signal: AbortSignal.timeout(20000), // bound each POST so a hung/slow receiver can't stall the delivery loop
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "HyperSignal-Hiring/1.0",
          "X-HyperSignal-Event": "matches.new",
          "X-HyperSignal-Schema": "2",
          "X-HyperSignal-Client": client.name,
          "X-HyperSignal-Delivery": deliveryId,
          "X-HyperSignal-Batch": `${b + 1}/${batches.length}`,
          "X-HyperSignal-Count": String(signals.length),
        },
        body: JSON.stringify({
          event: "matches.new",
          schema_version: 2,
          client: client.name,
          delivery_id: deliveryId,
          batch: { index: b + 1, total: batches.length, size },
          count: signals.length,        // signals in THIS batch
          total_count: rows.length,     // signals across the whole delivery
          signals,
        }),
      });
      if (!res.ok) { console.warn(`[deliver:${client.name}] webhook HTTP ${res.status} on batch ${b + 1}/${batches.length} — stopping, ${rows.length - sent} left for retry`); break; }
      for (const r of batch) markMatchDelivered(Number(r.match_id));
      sent += signals.length;
      if (b < batches.length - 1) await new Promise((r) => setTimeout(r, 400)); // pace batches so we don't flood the receiver
    } catch (e) {
      console.warn(`[deliver:${client.name}] webhook error on batch ${b + 1}: ${(e as Error).message} — will retry next cycle`);
      break;
    }
  }
  return sent;
}

/**
 * POST undelivered non-hiring SIGNALS (funding, tech changes, velocity, …) to the client's webhook —
 * the exact same machinery as job matches: batched by webhookBatchSize, 2xx-gated marking, stop on
 * the first failure so nothing is ever double-sent. Payload event is "signals.new" and each item
 * carries `signal_type` so a Zapier/Slack route can branch per type.
 */
export async function deliverSignals(client: ClientConfig): Promise<number> {
  const webhook = client.delivery?.webhook_url?.trim();
  const rows = getUndeliveredSignals(client.name);
  if (!rows.length) return 0;
  if (!webhook) { for (const r of rows) markSignalDelivered(Number(r.id)); return 0; } // dashboard-only sink

  const { webhookBatchSize } = dbGetSettings();
  const size = webhookBatchSize > 0 ? webhookBatchSize : rows.length;
  const batches: (typeof rows)[] = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  const deliveryId = randomUUID();
  let sent = 0;

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b]!;
    const items = batch.map((r) => {
      let detail: unknown = null;
      try { detail = r.detail ? JSON.parse(String(r.detail)) : null; } catch { /* keep null */ }
      return {
        signal_type: r.type, title: r.title, company: r.company ?? null, company_domain: r.domain || null,
        url: r.url ?? null, detail, observed_at: r.observed_at ?? null, first_seen_at: r.created_at,
      };
    });
    try {
      const res = await fetch(webhook, {
        method: "POST",
        signal: AbortSignal.timeout(20000),
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "HyperSignal-Hiring/1.0",
          "X-HyperSignal-Event": "signals.new",
          "X-HyperSignal-Schema": "1",
          "X-HyperSignal-Client": client.name,
          "X-HyperSignal-Delivery": deliveryId,
          "X-HyperSignal-Batch": `${b + 1}/${batches.length}`,
          "X-HyperSignal-Count": String(items.length),
        },
        body: JSON.stringify({
          event: "signals.new", schema_version: 1, client: client.name, delivery_id: deliveryId,
          batch: { index: b + 1, total: batches.length, size },
          count: items.length, total_count: rows.length, signals: items,
        }),
      });
      if (!res.ok) { console.warn(`[deliver-signals:${client.name}] webhook HTTP ${res.status} on batch ${b + 1}/${batches.length} — stopping, ${rows.length - sent} left for retry`); break; }
      for (const r of batch) markSignalDelivered(Number(r.id));
      sent += items.length;
      if (b < batches.length - 1) await new Promise((r) => setTimeout(r, 400));
    } catch (e) {
      console.warn(`[deliver-signals:${client.name}] webhook error on batch ${b + 1}: ${(e as Error).message} — will retry next cycle`);
      break;
    }
  }
  return sent;
}
