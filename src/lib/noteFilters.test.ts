import { describe, it, expect } from "vitest";
import { looksLikePayload as filter } from "./noteFilters";

/** As Global and Trending ask: notes from people the user did not choose. */
const looksLikePayload = (content: string) => filter(content, { strangers: true });

/** Base64 of `n` bytes from a fixed seed: the shape of an encrypted or binary payload. */
function base64(n: number, seed = 7): string {
  let x = seed;
  const bytes = Array.from({ length: n }, () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return (x >>> 16) & 0xff; // the high bits: the low ones of this generator barely change
  });
  return btoa(String.fromCharCode(...bytes));
}

describe("looksLikePayload: what the feed hides", () => {
  it("keeps hiding what it hid before", () => {
    expect(looksLikePayload('{"kind":1}')).toBe(true);
    expect(looksLikePayload("[1,2,3]")).toBe(true);
    expect(looksLikePayload('[["e","abc"],{"kind":1}]')).toBe(true);
    expect(looksLikePayload(base64(450))).toBe(true); // over 500 characters
    expect(looksLikePayload("nlogpost:abc")).toBe(true);
    expect(looksLikePayload("   ")).toBe(true);
  });

  // Seen December 2026: a third of the Global feed on large relays, 408 to 516 characters,
  // tagged #xvd-stat. The old rule wanted more than 500.
  it("hides a base64 blob under 500 characters", () => {
    for (const n of [150, 306, 330, 375]) {
      const blob = base64(n, n);
      expect(blob.length).toBeLessThan(510);
      expect(looksLikePayload(blob)).toBe(true);
    }
  });

  // Seen December 2026 with #ps_room_…: `ps2:` + a 16-byte IV + the ciphertext + a 32-byte MAC.
  it("hides an app's encrypted message posted as a note", () => {
    const ps2 = `ps2:${base64(16, 1)}:${base64(290, 2)}:${base64(32, 3)}`;
    expect(looksLikePayload(ps2)).toBe(true);
    expect(looksLikePayload(`${base64(48, 4)}?iv=${base64(16, 5)}`)).toBe(true);
  });

  it("shows notes, links and references", () => {
    expect(looksLikePayload("GM! Going for a walk, then coding on Vega all day.")).toBe(false);
    expect(looksLikePayload("A".repeat(10) + " " + "word ".repeat(80))).toBe(false);
    expect(looksLikePayload(`https://example.com/${"path/".repeat(60)}?q=${base64(30)}`)).toBe(false);
    expect(looksLikePayload(`nostr:nevent1${"qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(8)}`)).toBe(false);
    // A bare bech32 reference or invoice is all lower case, however long.
    expect(looksLikePayload(`naddr1${"qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(10)}`)).toBe(false);
    expect(looksLikePayload(`lnbc2500u1${"qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(10)}`)).toBe(false);
    // A hash or a short token is not a payload.
    expect(looksLikePayload(base64(60))).toBe(false);
    expect(looksLikePayload("nostr:npub1z4tqm54fnaprwjr4le73sj5cacfpe6zuylawrr9hcfgupruhs0asnzt3pm")).toBe(false);
  });

  // Seen December 2026: every note starting with `[` was hidden as JSON, ordinary posts included.
  it("shows a note that starts with a bracketed label, and hides a bot's message", () => {
    expect(looksLikePayload("[PIANO] Grateful Even for the Things That Broke Me... | Amor Fati Piano")).toBe(false);
    expect(looksLikePayload("[ SnowCait/nostter ] Merge pull request #2864 from SnowCait/replace-browser-polyfills")).toBe(false);
    expect(looksLikePayload("[Security Desk | New Delhi | 2026-12-06 06:36 UTC]\nNot a static report.")).toBe(false);
    expect(looksLikePayload("[SILENT]")).toBe(false);
    expect(looksLikePayload('[dm:[#0d09077666f0cef0]|[#29ac4afa02e06978]] {"route":{"id":"1796538072029039-72029"}}')).toBe(true);
    expect(looksLikePayload('[broadcast:[#29ac4afa02e06978]] {"route":{"id":"1"}}')).toBe(true);
  });

  it("shows Cashu, which is posted for people: a token to redeem, a payment request to pay", () => {
    const body = base64(300).replace(/=+$/, "");
    expect(looksLikePayload(`cashuA${body}`)).toBe(false);
    expect(looksLikePayload(`cashuB${body}`)).toBe(false);
    expect(looksLikePayload(`creqA${body}`)).toBe(false);
    expect(looksLikePayload(`CASHUB${body}`)).toBe(false);
  });

  // From the notes check: a token over 500 characters fell to the old blob rule, on every tab.
  it("shows a long Cashu token on every tab", () => {
    const long = `cashuA${"QUJD".repeat(200)}`; // 806 characters, the first 100 pure base64
    expect(long.length).toBeGreaterThan(500);
    expect(filter(long)).toBe(false);
    expect(filter(long, { strangers: true })).toBe(false);
    expect(filter(`creqA${"QUJD".repeat(200)}`)).toBe(false);
  });

  // From review: on Following a hidden note disappears, and someone followed may post a key on purpose.
  it("applies the wider rules only to notes from strangers", () => {
    const blob = base64(330, 9);
    const ps2 = `ps2:${base64(16, 1)}:${base64(290, 2)}:${base64(32, 3)}`;
    expect(filter(blob)).toBe(false);
    expect(filter(ps2)).toBe(false);
    expect(filter(blob, { strangers: true })).toBe(true);
    expect(filter(ps2, { strangers: true })).toBe(true);
    // The narrow rules hold everywhere.
    expect(filter('{"kind":1}')).toBe(true);
    expect(filter(base64(450))).toBe(true);
  });

  it("decides quickly on long hostile input", () => {
    const inputs = [
      "a:".repeat(50_000),
      `ps2:${"A".repeat(100_000)}:`,
      `${"Ab1".repeat(40_000)}?iv=`,
      ":" + "Ab1+".repeat(25_000),
      "[" + "]".repeat(100_000),
      "[" + "a".repeat(300) + "x".repeat(100_000),
    ];
    const start = performance.now();
    for (const s of inputs) looksLikePayload(s);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
