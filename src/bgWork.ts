// Work with no window of its own: signal scans, deliveries, looking up company websites. Quitting in the
// middle of it can lose a change for good, so "Quit when I close this window" waits until it is done.
let running = 0;
export async function trackBg<T>(fn: () => Promise<T>): Promise<T> {
  running++;
  try { return await fn(); } finally { running--; }
}
export const bgWorkRunning = (): boolean => running > 0;
