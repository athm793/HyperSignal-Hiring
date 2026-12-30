/** Read a response as text, up to a limit. A server that streams without end otherwise fills memory
 *  until the timeout (550 MB in 3 seconds, measured), with two dozen requests doing it at once. */
export async function readText(res: Response, maxBytes = 25 * 1024 * 1024): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { void reader.cancel().catch(() => {}); throw new Error(`the page is larger than ${Math.round(maxBytes / 1048576)} MB`); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
