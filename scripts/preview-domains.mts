// Check extracted domains on public data without opening the signals database.
import { extractDomain } from "../src/normalize.ts";

const response = await fetch("https://api.thejobsapi.com/v1/demo/jobs?limit=100", {
  signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error(`Sample returned HTTP ${response.status}`);
const page = await response.json() as { jobs: { url: string; organization: string }[] };
const employers = new Map<string, Set<string>>();
for (const job of page.jobs) {
  const domain = extractDomain(job.url);
  if (!domain || !job.organization) continue;
  const names = employers.get(domain) ?? new Set<string>();
  names.add(job.organization);
  employers.set(domain, names);
}
console.log(`Checked ${page.jobs.length} jobs. Domains with multiple employer names:`);
for (const [domain, names] of employers) {
  if (names.size > 1) console.log(domain, names.size);
}
