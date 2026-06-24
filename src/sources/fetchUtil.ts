export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const DEFAULT_TIMEOUT = 15000;

export async function getText(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT): Promise<{ status: number; text: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      ...init,
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept-Language": "en-US,en;q=0.9",
        ...(init.headers ?? {}),
      },
    });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

export async function getJson<T = unknown>(url: string, init: RequestInit = {}): Promise<T> {
  const { status, text } = await getText(url, {
    ...init,
    headers: { Accept: "application/json", ...(init.headers ?? {}) },
  });
  if (status < 200 || status >= 300) throw new Error(`HTTP ${status} for ${url}`);
  return JSON.parse(text) as T;
}
