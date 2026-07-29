import { test } from "node:test";
import assert from "node:assert/strict";
import { fixMojibake } from "./normalize.ts";

// The repair has to be safe in BOTH directions. Failing to fix garbled text is a cosmetic bug;
// "fixing" text that was already correct is data corruption, so most of these guard that side.

/** Produce the exact bytes a feed sends when it double-encodes `s`. Generated rather than typed as a
 *  literal on purpose: real mojibake contains C1 control characters (U+0080-U+009F) which are
 *  invisible and do not reliably survive being written into a source file — a hand-typed fixture
 *  silently loses them and then tests a string that could never occur. That is exactly how the first
 *  draft of this test produced a false failure. */
const garble = (s: string) => Buffer.from(s, "utf8").toString("latin1");

const REAL_WORLD = [
  "Universia Perú",                      // combining accent
  "Universia Perú",                       // precomposed
  "شُعلة | Shu'la",   // Arabic with a diacritic — the live RemoteOK case
  "深圳市前海跨境", // Chinese
  "Café à Paris",
  "Ação Ltda",
  "日本電気株式会社",
  "Zürich GmbH",
  "\u{1D5E9}\u{1D5D4}",                        // astral plane (4-byte UTF-8)
];

test("repairs UTF-8 that was decoded as Latin-1", () => {
  for (const good of REAL_WORLD) {
    const bad = garble(good);
    assert.notEqual(bad, good, `${good} should garble into something different`);
    assert.equal(fixMojibake(bad), good, `failed to repair ${JSON.stringify(bad)}`);
  }
});

test("leaves already-correct text alone, including non-Latin scripts", () => {
  for (const s of [...REAL_WORLD, "Stripe", "", "  spaced  ", "100% remote", "C++ / C#"])
    assert.equal(fixMojibake(s), s, `must not touch ${JSON.stringify(s)}`);
});

test("leaves genuine Latin-1 text that merely looks suspicious", () => {
  // A lead byte followed by a NON-continuation byte fails the signature, and would not round-trip.
  for (const s of ["Ãü", "ÂÂÂ", "éé"])
    assert.equal(fixMojibake(s), s);
});

test("declines to convert when the bytes are not valid UTF-8", () => {
  // A lead byte promising more continuations than follow decodes to U+FFFD — refuse it rather than
  // storing a replacement character where a real name used to be.
  assert.equal(fixMojibake("ð"), "ð");
});

test("passes null and undefined straight through", () => {
  assert.equal(fixMojibake(null), null);
  assert.equal(fixMojibake(undefined), null);
});

test("is idempotent — repairing twice equals repairing once", () => {
  for (const good of REAL_WORLD) {
    const once = fixMojibake(garble(good));
    assert.equal(fixMojibake(once), once);
  }
});
