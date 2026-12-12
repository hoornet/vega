import { fetchWithProxy as fetch } from "../proxy";
import type { PodcastEpisode, V4VRecipient } from "../../types/podcast";
import { payInvoiceViaNWC, payKeysendViaNWC, NwcTimeoutError } from "../lightning/nwc";
import { invoiceAmountProblem } from "../lightning/invoice";
import { clipText } from "../utils";
import { useV4VStore } from "../../stores/v4v";
import { useToastStore } from "../../stores/toast";

const LNURL_CACHE: Record<string, string> = {};

async function fetchLnurlPayInvoice(lud16: string, amountMsats: number): Promise<string | null> {
  try {
    const [name, domain] = lud16.split("@");
    if (!name || !domain) return null;

    // Fetch LNURL-pay endpoint
    const wellKnownUrl = `https://${domain}/.well-known/lnurlp/${name}`;
    const cacheKey = wellKnownUrl;

    let callbackUrl = LNURL_CACHE[cacheKey];
    if (!callbackUrl) {
      const res = await fetch(wellKnownUrl);
      if (!res.ok) return null;
      const data = await res.json();
      if (!data.callback) return null;
      callbackUrl = data.callback;
      LNURL_CACHE[cacheKey] = callbackUrl;
    }

    // Request invoice
    const separator = callbackUrl.includes("?") ? "&" : "?";
    const invoiceRes = await fetch(`${callbackUrl}${separator}amount=${amountMsats}`);
    if (!invoiceRes.ok) return null;
    const invoiceData = await invoiceRes.json();
    // JSON from the recipient's server: an invoice is a string, and anything else is no invoice.
    return typeof invoiceData?.pr === "string" && invoiceData.pr ? invoiceData.pr : null;
  } catch {
    return null;
  }
}

function getRecipients(episode: PodcastEpisode): V4VRecipient[] {
  if (episode.value && episode.value.length > 0) return episode.value;
  return [];
}

/**
 * How a payment ended. "sent": the request went out, or may have (the relay
 * did not say no), and the wallet did not answer in time; the sats have most
 * likely left, so it is counted. Until October 2026 it was a failure, and the counter stayed at zero
 * while 1-sat payments were arriving.
 */
export type PayOutcome = { outcome: "paid" | "sent" } | { outcome: "failed"; reason: string };

function describeFailure(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return clipText(text.replace(/^Error:\s*/i, ""), 90) || "no reason given";
}

async function settle(request: Promise<unknown>): Promise<PayOutcome> {
  try {
    await request;
    return { outcome: "paid" };
  } catch (err) {
    if (err instanceof NwcTimeoutError) return { outcome: "sent" };
    return { outcome: "failed", reason: describeFailure(err) };
  }
}

async function payRecipient(
  recipient: V4VRecipient,
  amountMsats: number,
  nwcUri: string,
): Promise<PayOutcome> {
  if (!recipient.address) return { outcome: "failed", reason: "the recipient has no address" };

  const isLnAddress = recipient.address.includes("@");
  const isNodePubkey = /^[0-9a-f]{66}$/i.test(recipient.address);

  if (isLnAddress) {
    const from = clipText(recipient.address, 60);
    const invoice = await fetchLnurlPayInvoice(recipient.address, amountMsats);
    if (!invoice) return { outcome: "failed", reason: `no invoice came from ${from}` };
    // The wallet pays what the invoice says, not what was asked for.
    const problem = invoiceAmountProblem(invoice, amountMsats);
    if (problem) return { outcome: "failed", reason: `the invoice from ${from} ${problem}` };
    return settle(payInvoiceViaNWC(nwcUri, invoice));
  }

  if (isNodePubkey) {
    const tlvRecords: { type: number; value: string }[] = [];
    if (recipient.customKey && recipient.customValue) {
      tlvRecords.push({
        type: parseInt(recipient.customKey, 10),
        value: recipient.customValue,
      });
    }
    return settle(payKeysendViaNWC(nwcUri, recipient.address, amountMsats, tlvRecords));
  }

  return { outcome: "failed", reason: "the address is neither a Lightning address nor a node key" };
}

/**
 * A payment that did not go out: on the dashboard, and in a toast once per recipient. `told` is the
 * names one stream or one boost has said already; shared between them, a late failure of the last
 * episode's kept the next episode's quiet. `onCard` is false once its episode is no longer the one
 * on the dashboard.
 */
function reportFailure(recipient: V4VRecipient, reason: string, told: Set<string>, { onCard, streaming }: { onCard: boolean; streaming: boolean }): void {
  const name = recipient.name || recipient.address || "a recipient";
  if (onCard) useV4VStore.getState().setLastFailure({ recipient: name, reason });
  if (told.has(name)) return;
  told.add(name);
  useToastStore.getState().addToast(`Couldn't pay ${clipText(name, 40)}: ${reason}.${streaming ? " Streaming goes on." : ""}`, "warning", { key: `v4v:${name}` });
}

/**
 * Splits a round's sats between recipients in whole sats, exactly `sats` in all, the amount the
 * countdown announced. Each sat goes to the recipient owed the most, and `owed` carries what each
 * is still owed (or was paid ahead) to the next round, so a small share is paid in turn instead
 * of being rounded up every round: with nine recipients, rounding each share up to a sat made a
 * 10-sat round pay at least nine and possibly more than ten.
 */
export function splitRound(sats: number, shares: number[], owed: number[]): { pay: number[]; owed: number[] } {
  const due = shares.map((share, i) => (owed[i] ?? 0) + sats * share);
  const pay = shares.map(() => 0);
  for (let n = Math.floor(sats); n > 0; n--) {
    let most = 0;
    for (let i = 1; i < due.length; i++) if (due[i] - pay[i] > due[most] - pay[most]) most = i;
    pay[most] += 1;
  }
  return { pay, owed: due.map((d, i) => d - pay[i]) };
}

const LIMIT_REASON = { episode: "Per-episode cap reached", week: "Weekly budget reached" } as const;

let streamingInterval: number | null = null;

/** A round of payments goes out after this much listening: one payment per recipient every five minutes, not every minute, so wallets and LNURL servers are not asked sixty times an hour. */
export const ROUND_SECONDS = 300;

/**
 * Streams sats while the episode is being listened to.
 *
 * The clock is listening time, not wall time: a second counts only when `isListening()` says the
 * episode is playing. Until December 2026 it was a one-minute interval that never looked at the
 * player, so a paused episode went on paying until a cap stopped it. Where the round stands is
 * published as `useV4VStore().round`, for the countdown in the player bar and on Value 4 Value:
 * the first payment comes after five minutes of listening, and the counter sat at zero until then.
 *
 * A round never pays more than the per-episode cap and the weekly budget leave
 * (`useV4VStore().allowance`), and the countdown shows that amount. Until December 2026 the caps
 * were checked only before a round, so a 10-sat cap let a 25-sat round through; the per-episode
 * cap started again whenever streaming was switched off and on; and the weekly budget did not
 * count the episode playing, whose sats reached the history only when streaming stopped. Each
 * session is now written to the history as its payments land.
 */
export function startStreaming(
  episode: PodcastEpisode,
  satsPerMinute: number,
  nwcUri: string,
  onPayment: (amount: number) => void,
  isListening: () => boolean,
): number {
  stopStreaming();

  const told = new Set<string>();
  const recipients = getRecipients(episode);

  if (recipients.length === 0) return -1;

  const v4vStore = useV4VStore.getState();
  v4vStore.resetCurrentEpisodeSats();
  // This session's own totals, for its history entry: a payment that lands after a stop, or
  // after the next episode began, still goes to the session that sent it.
  const sessionId = `${episode.guid}:${Date.now()}`;
  let sessionSats = 0;
  const perRecipient: Record<string, number> = {};

  const totalSplit = recipients.reduce((sum, r) => sum + r.split, 0);
  const shares = recipients.map((r) => (totalSplit > 0 ? r.split / totalSplit : 1 / recipients.length));
  let owed = recipients.map(() => 0);
  const fullRound = satsPerMinute * (ROUND_SECONDS / 60);

  // Listening since the last round went out, and the sats it has earned (one minute's worth per
  // full minute). Both keep counting while a round is being paid, so no minute listened is lost.
  let listened = 0;
  let accumulatedSats = 0;
  const publish = (paying: boolean) => {
    const { left, limit } = useV4VStore.getState().allowance(episode.guid);
    // A round that takes all that is left is the last one, whether the limits cut it or it
    // fits exactly (Cursor Bugbot on #276: an exact fit was announced as an ordinary round).
    const last = left <= fullRound;
    useV4VStore.getState().setRound({ listened, length: ROUND_SECONDS, sats: Math.min(left, fullRound), paying, limit: last ? limit : null });
  };
  const stopAtLimit = (limit: "episode" | "week" | null) => {
    const reason = LIMIT_REASON[limit ?? "episode"];
    useToastStore.getState().addToast(reason, "warning", 6000);
    useV4VStore.getState().setCapReachedReason(reason);
    stopStreaming();
  };
  const record = () => {
    useV4VStore.getState().upsertHistoryEntry({
      id: sessionId,
      episodeGuid: episode.guid,
      episodeTitle: episode.title,
      showTitle: episode.showTitle || "",
      satsStreamed: sessionSats,
      satsBoosted: 0,
      recipients: Object.entries(perRecipient).map(([name, sats]) => ({ name, address: "", sats })),
      timestamp: Date.now(),
    });
  };

  // One round of payments at a time: a wallet that takes its 30 s per
  // recipient can still be paying when the next round is due, and two rounds
  // at once paid twice.
  let paying = false;
  // Nothing left to stream to this episode, or this week: say so now, not after a minute of
  // counting down to a payment of 0 sats.
  const atStart = useV4VStore.getState().allowance(episode.guid);
  if (atStart.left <= 0) {
    stopAtLimit(atStart.limit);
    return -1;
  }

  publish(false);
  const id = window.setInterval(async () => {
    if (!isListening()) return;
    listened += 1;

    // Every second, not once a minute: a boost can spend the weekly budget at any moment. Not
    // while a round is on its way, whose payments are what brings the allowance down.
    const { left, limit } = useV4VStore.getState().allowance(episode.guid);
    if (!paying && left <= 0) {
      stopAtLimit(limit);
      return;
    }
    if (listened % 60 === 0) {
      accumulatedSats += satsPerMinute;
    }

    if (listened < ROUND_SECONDS || paying) {
      publish(paying);
      return;
    }

    // A round takes one round of listening and one round of sats, never more: the clock and the
    // sats go on while a round is paid, and a round that took over ten minutes once paid all that
    // had piled up for 300 seconds, so the next round found the time but no sats.
    const roundSats = Math.min(accumulatedSats, fullRound);
    accumulatedSats -= roundSats;
    listened -= ROUND_SECONDS;
    // What the limits leave, read now: no more than that goes out in this round.
    const allowed = useV4VStore.getState().allowance(episode.guid);
    if (allowed.left <= 0) {
      stopAtLimit(allowed.limit);
      return;
    }
    const satsToSend = Math.min(roundSats, allowed.left);
    if (satsToSend <= 0) {
      publish(false);
      return;
    }

    paying = true;
    publish(true);
    const split = splitRound(satsToSend, shares, owed);
    owed = split.owed;
    try {
    for (const [i, recipient] of recipients.entries()) {
      const recipientSats = split.pay[i];
      if (recipientSats <= 0) continue;
      const amountMsats = recipientSats * 1000;

      const result = await payRecipient(recipient, amountMsats, nwcUri);
      // False when streaming stopped, or moved to the next episode, while this was on its way.
      const streaming = streamingInterval === id;
      if (result.outcome === "failed") {
        reportFailure(recipient, result.reason, told, { onCard: streaming, streaming });
        continue;
      }
      // Paid, or sent without the wallet's answer: the sats left either way.
      onPayment(recipientSats);
      if (streaming) useV4VStore.getState().addCurrentEpisodeSats(recipientSats, result.outcome === "sent");
      const key = recipient.name || recipient.address || "unknown";
      perRecipient[key] = (perRecipient[key] || 0) + recipientSats;
      sessionSats += recipientSats;
      record();
    }
    } finally {
      paying = false;
      // Streaming may have been stopped while the round was on its way.
      if (streamingInterval === id) publish(false);
    }
  }, 1000);
  streamingInterval = id;

  return streamingInterval;
}

export function stopStreaming() {
  if (streamingInterval !== null) {
    clearInterval(streamingInterval);
    streamingInterval = null;
  }
  useV4VStore.getState().setRound(null);
}

/** `isCurrent` says whether the boosted episode is still the one playing when a payment ends. */
export async function boost(
  episode: PodcastEpisode,
  totalSats: number,
  nwcUri: string,
  isCurrent: () => boolean = () => true,
): Promise<number> {
  const recipients = getRecipients(episode);
  if (recipients.length === 0) return 0;

  const totalSplit = recipients.reduce((sum, r) => sum + r.split, 0);
  let paid = 0;
  const told = new Set<string>();

  for (const recipient of recipients) {
    const share = totalSplit > 0 ? recipient.split / totalSplit : 1 / recipients.length;
    const recipientSats = Math.max(1, Math.round(totalSats * share));
    const amountMsats = recipientSats * 1000;

    const result = await payRecipient(recipient, amountMsats, nwcUri);
    if (result.outcome === "failed") {
      reportFailure(recipient, result.reason, told, { onCard: isCurrent(), streaming: false });
      continue;
    }
    paid += recipientSats;
  }

  // In the history, which the weekly budget and the dashboard's totals read. Until December 2026
  // a boost reached only the player bar's counter: it was in no budget and never in History.
  if (paid > 0) {
    useV4VStore.getState().addHistoryEntry({
      episodeGuid: episode.guid,
      episodeTitle: episode.title,
      showTitle: episode.showTitle || "",
      satsStreamed: 0,
      satsBoosted: paid,
      recipients: [],
      timestamp: Date.now(),
    });
  }
  return paid;
}
