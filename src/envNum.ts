/**
 * Read a numeric environment variable, falling back to its default when the value is unusable.
 *
 * `Math.max(1, Number(process.env.X ?? 8))` looks safe and is not: Number("fast") is NaN, and
 * Math.max(1, NaN) is NaN too. As a concurrency limit that never admits anything (`0 < NaN` is
 * false), so one typo in .env froze every fetch with no error. As a timeout it throws.
 */
export function envNum(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.warn(`[env] ${name}="${raw}" is not a number, so the default (${fallback}) is used`);
    return fallback;
  }
  return Math.max(min, n);
}
