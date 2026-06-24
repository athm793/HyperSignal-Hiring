import { getUndelivered, markMatchDelivered } from "./db.ts";
import type { ClientConfig } from "./types.ts";

/** True when a client should be delivered the moment new matches land (default). */
export function isRealtime(client: ClientConfig): boolean {
  return (client.delivery?.mode ?? "realtime") === "realtime";
}

/** POST any undelivered matches for a client to its webhook, then mark delivered. */
export async function deliver(client: ClientConfig): Promise<number> {
  const webhook = client.delivery?.webhook_url?.trim();
  const rows = getUndelivered(client.name);
  if (!rows.length) return 0;

  if (!webhook) {
    // No webhook configured: mark delivered so the dashboard is the sole sink.
    for (const r of rows) markMatchDelivered(Number(r.match_id));
    return 0;
  }

  const signals = rows.map((r) => ({
    id: r.id, company: r.company, title: r.title,
    location: r.location, state: r.state, remote: !!r.remote,
    source: r.source, url: r.url, posted_at: r.posted_at,
    match_reason: r.matchReason,
  }));

  try {
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: client.name, count: signals.length, signals }),
    });
    if (!res.ok) { console.warn(`[deliver:${client.name}] webhook HTTP ${res.status} — leaving undelivered for retry`); return 0; }
    for (const r of rows) markMatchDelivered(Number(r.match_id));
    return signals.length;
  } catch (e) {
    console.warn(`[deliver:${client.name}] webhook error: ${(e as Error).message} — will retry next cycle`);
    return 0;
  }
}
