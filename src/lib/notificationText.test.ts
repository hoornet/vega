import { describe, it, expect, vi } from "vitest";
import { nip19 } from "@nostr-dev-kit/ndk";
import { noteForNotification } from "./notificationText";

const ALICE = "a".repeat(64);
const NOTE = "c".repeat(64);
const npub = nip19.npubEncode(ALICE);
const nprofile = nip19.nprofileEncode({ pubkey: ALICE, relays: ["wss://relay.example"] });
const named = (name: string) => vi.fn(async () => name);

describe("noteForNotification", () => {
  it("names people in place of keys, whichever way the key is written", async () => {
    for (const ref of [`nostr:${nprofile}`, `nostr:${npub}`, npub, `nostr:${npub.toUpperCase()}`]) {
      expect(await noteForNotification(`${ref} I like it`, named("Harpo"))).toBe("@Harpo I like it");
    }
  });

  it("uses a short address for someone past the first three, and asks for each name once", async () => {
    const keys = ["1", "2", "3", "4"].map((c) => c.repeat(64));
    const nameFor = vi.fn(async (pk: string) => `n${pk[0]}`);
    const text = keys.concat(keys[0]).map((k) => `nostr:${nip19.npubEncode(k)}`).join(" ");
    expect(await noteForNotification(text, nameFor)).toMatch(/^@n1 @n2 @n3 @npub1\S+….* @n1$/);
    expect(nameFor).toHaveBeenCalledTimes(3);
  });

  it("says what other references are, and leaves web addresses alone", async () => {
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: ALICE, identifier: "x" });
    expect(await noteForNotification(`see nostr:${nip19.neventEncode({ id: NOTE })} and nostr:${naddr}`, named("x"))).toBe("see (a note) and (an article)");
    const short = `https://njump.me/${npub}`;
    expect(await noteForNotification(short, named("x"))).toBe(short);
  });

  it("does not show a broken key", async () => {
    expect(await noteForNotification("hi nostr:npub1qqqqqq there", named("x"))).toBe("hi … there");
  });

  it("ends at a whole word", async () => {
    const shown = await noteForNotification("caution ".repeat(40), named("x"));
    expect(shown).toMatch(/^(caution )+caution…$/);
    expect(shown.length).toBeLessThanOrEqual(120);
  });

  it("puts a note on one line and lets none of it be read as markup", async () => {
    expect(await noteForNotification('a\n\n<a href="https://evil.example">b</a>', named("x"))).toBe('a ‹a href="https://evil.example">b‹/a>');
    expect(await noteForNotification(`nostr:${npub}`, named("<b>x"))).toBe("@‹b>x");
  });

  it("is quick with hostile text", async () => {
    const started = performance.now();
    for (const s of ["npub1", "nostr:", " ", "nostr:npub1".padEnd(200, "q") + " "]) await noteForNotification(s.repeat(20_000), named("x"));
    expect(performance.now() - started).toBeLessThan(200);
  });
});
