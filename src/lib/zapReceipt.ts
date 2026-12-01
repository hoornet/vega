import type { NDKEvent } from "@nostr-dev-kit/ndk";

/**
 * Who zapped, how much, what they said and for which note, as the receipt
 * tells it. The zapper is the author of the embedded zap request (what they
 * signed); the receipt's `P` tag is the LN provider's word and only a fallback.
 * Whether the request is genuinely the zapper's, and whether the receipt comes
 * from the recipient's LN provider, are not checked here, so a forged receipt
 * can still name anyone and any amount (a known gap, see "Notifications" in
 * CLAUDE.md).
 */
export function parseReceipt(receipt: NDKEvent): { amount: number | null; senderPubkey: string | null; comment: string; noteId: string | null } {
  let amount: number | null = null;
  let senderPubkey: string | null = null;
  let comment = "";
  const noteId = receipt.tags.find((t) => t[0] === "e")?.[1] ?? null;

  // Amount + comment come from the embedded zap request in the "description" tag
  const desc = receipt.tags.find((t) => t[0] === "description")?.[1];
  if (desc) {
    try {
      const zapReq = JSON.parse(desc) as { pubkey?: string; content?: string; tags?: string[][] };
      if (typeof zapReq.pubkey === "string" && /^[0-9a-f]{64}$/i.test(zapReq.pubkey)) senderPubkey = zapReq.pubkey.toLowerCase();
      comment = typeof zapReq.content === "string" ? zapReq.content : "";
      const msats = Number(zapReq.tags?.find((t) => t[0] === "amount")?.[1]);
      if (Number.isFinite(msats) && msats > 0) amount = Math.round(msats / 1000);
    } catch { /* malformed */ }
  }
  if (!senderPubkey) senderPubkey = receipt.tags.find((t) => t[0] === "P")?.[1] ?? null;

  return { amount, senderPubkey, comment, noteId };
}
