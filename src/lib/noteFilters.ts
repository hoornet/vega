/**
 * Content that is not a note for a person to read: a relay's, a bot's or an
 * app's payload posted as kind 1. The feed hides these; so does anything that
 * picks people from the feed's notes.
 *
 * `strangers`: the notes are from people the user did not choose (Global,
 * Trending), so the wider rules for blobs and apps' encrypted messages apply
 * too. On Following a hidden note simply disappears, and someone followed may
 * post a key or a token on purpose, so only the narrow rules apply there.
 */
export function looksLikePayload(content: string, { strangers = false }: { strangers?: boolean } = {}): boolean {
  const c = content.trim();
  if (!c || c.startsWith("{")) return true;
  if (CASHU.test(c)) return false;
  if (c.startsWith("[") && (isJson(c) || BOT_MESSAGE.test(c))) return true;
  // A base64 blob, or a relay protocol message.
  if (c.length > 500 && /^[A-Za-z0-9+/=]{50,}$/.test(c.slice(0, 100))) return true;
  if (c.startsWith("nlogpost:") || c.startsWith("T1772")) return true;
  if (strangers && (isBlob(c) || isSealedMessage(c))) return true;
  return false;
}

/**
 * A bracketed label followed at once by a JSON object, on the first line: a
 * bot's protocol message (`[dm:[#…]|[#…]] {"route":…}`, December 2026). A note
 * that only starts with a label (`[PIANO] …`, `[ owner/repo ] …`) is a note:
 * until December 2026 every note starting with `[` was hidden as JSON.
 */
const BOT_MESSAGE = /^\[[^\n]{0,300}\]\s*\{"/;

/** Whether the text is JSON. Very long text starting with `[` is taken as data without parsing it. */
function isJson(c: string): boolean {
  if (c.length > 200_000) return true;
  try {
    JSON.parse(c);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cashu is base64 and is meant for people: a token (`cashuA…`, `cashuB…`) to
 * redeem, a payment request (`creqA…`) to pay, in either case. No rule hides
 * it. Until December 2026 a token over 500 characters fell to the old blob
 * rule, on every tab.
 */
const CASHU = /^(cashu[ab]|creqa)/i;

/** A base64 (or base64url) character run, with its padding. */
const BASE64 = "[A-Za-z0-9+/_-]";
const BLOB = new RegExp(`^${BASE64}+={0,2}$`);
/** `scheme:part:part…`, every part base64 of 16 characters or more: an app's encrypted message. */
const SEALED = new RegExp(`^[A-Za-z][A-Za-z0-9]{0,15}:(?:${BASE64}{16,}={0,2}:)+${BASE64}{16,}={0,2}$`);
/** NIP-04's form, `ciphertext?iv=…`, posted where a note belongs. */
const NIP04 = /^[A-Za-z0-9+/]{16,}={0,2}\?iv=[A-Za-z0-9+/]{16,}={0,2}$/;

/**
 * One unbroken token of 200 characters or more, mixing upper case, lower case
 * and digits, is data, whatever its length. Seen December 2026: one account
 * filled a third of the Global feed on large relays with 400 to 500 character
 * blobs, under the old 500-character floor. Bech32 (npub1…, naddr1…, a
 * Lightning invoice) is all lower case, a URL has dots, so neither is caught.
 * Cashu is let through before this is asked (`CASHU`).
 */
function isBlob(c: string): boolean {
  if (c.length < 200 || !BLOB.test(c)) return false;
  return /[A-Z]/.test(c) && /[a-z]/.test(c) && /[0-9]/.test(c);
}

/** An encrypted message an app posted as a note: `ps2:iv:ciphertext:mac` (December 2026), or NIP-04's form. */
function isSealedMessage(c: string): boolean {
  return SEALED.test(c) || NIP04.test(c);
}
