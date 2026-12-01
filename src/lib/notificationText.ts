import { nip19 } from "@nostr-dev-kit/ndk";
import { clipWords, shortNpub } from "./utils";

/** The most of a note that is read for its notification, and the most that is shown. */
const READ = 2000;
const SHOWN = 120;
/** People whose names are looked up for one notification; any more are shown as a short address. */
const NAMED = 3;

// A reference on its own, not the tail of a web address or of a longer word.
const REFERENCE = /(^|[^a-z0-9/])(?:nostr:(?:\/\/)?)?((?:npub1|nprofile1|note1|nevent1|naddr1)[02-9ac-hj-np-z]+)/gi;

/** The person a reference names, or the word for the thing it names; null for one that does not decode. */
function read(reference: string): { pubkey: string } | { word: string } | null {
  try {
    const decoded = nip19.decode(reference.toLowerCase());
    switch (decoded.type) {
      case "npub": return { pubkey: decoded.data };
      case "nprofile": return { pubkey: decoded.data.pubkey };
      case "note": case "nevent": return { word: "(a note)" };
      case "naddr": return { word: decoded.data.kind === 30023 ? "(an article)" : "(a link)" };
      default: return null;
    }
  } catch {
    return null;
  }
}

/**
 * A note as a desktop notification shows it: people by name in place of keys, one line, cut at the
 * end of a word. `<` becomes `‹`: notification servers read the body as markup, and a note is
 * someone else's words, which must not become a link or formatting there.
 */
export async function noteForNotification(content: string, nameFor: (pubkey: string) => Promise<string>): Promise<string> {
  const text = content.slice(0, READ);
  const people: string[] = [];
  for (const [, , reference] of text.matchAll(REFERENCE)) {
    const named = read(reference);
    if (named && "pubkey" in named && !people.includes(named.pubkey)) people.push(named.pubkey);
  }
  const names = new Map(await Promise.all(people.slice(0, NAMED).map(async (pubkey) => [pubkey, await nameFor(pubkey)] as const)));
  const shown = text.replace(REFERENCE, (_whole, before: string, reference: string) => {
    const named = read(reference);
    if (!named) return `${before}…`;
    return before + ("word" in named ? named.word : `@${names.get(named.pubkey) ?? shortNpub(named.pubkey)}`);
  });
  return clipWords(shown.replace(/</g, "‹").replace(/\s+/g, " ").trim(), SHOWN);
}
