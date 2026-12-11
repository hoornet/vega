import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PodcastEpisode } from "../../types/podcast";

const wallet = vi.hoisted(() => ({ answer: "paid" as "paid" | "timeout" | "error" | "unpublished" }));
vi.mock("../lightning/nwc", async () => {
  const actual = await vi.importActual<typeof import("../lightning/nwc")>("../lightning/nwc");
  const pay = async () => {
    if (wallet.answer === "paid") return "preimage";
    if (wallet.answer === "timeout") throw new actual.NwcTimeoutError("NWC payment");
    if (wallet.answer === "unpublished") throw new Error("Not enough relays received the event (0 published, 1 required)");
    throw new Error("Insufficient balance");
  };
  return { ...actual, payInvoiceViaNWC: vi.fn(pay), payKeysendViaNWC: vi.fn(pay) };
});
// The recipient's server. By default it answers with an invoice for exactly the amount asked
// (`amount=`, in millisatoshis; one millisatoshi is ten pico-bitcoin, `p`).
// Each address's server has its own callback, so `host` says whose invoice is asked for.
type InvoiceFor = (msats: number, host: string) => string | null;
const exact: InvoiceFor = (msats) => `lnbc${msats * 10}p1pvjluez`;
const lnurl = vi.hoisted(() => ({ invoice: null as unknown as (msats: number, host: string) => string | null }));
vi.mock("../proxy", () => ({
  fetchWithProxy: async (url: string) => {
    const request = new URL(url);
    const invoice = lnurl.invoice(Number(request.searchParams.get("amount")), request.host);
    return {
      ok: invoice !== null,
      json: async () => (url.includes("/.well-known/") ? { callback: `https://${request.host}/cb` } : { pr: invoice }),
    };
  },
}));

import { startStreaming, stopStreaming, boost, splitRound } from "./v4v";
import { useV4VStore } from "../../stores/v4v";
import { useToastStore } from "../../stores/toast";
import { payInvoiceViaNWC } from "../lightning/nwc";

const episode = {
  guid: "ep1", title: "Episode", showTitle: "Show",
  value: [{ name: "Host", address: "host@pay.example", split: 100 }],
} as unknown as PodcastEpisode;
const NWC = "nostr+walletconnect://w?relay=wss://r&secret=s";
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
/** What the player says; streaming counts only the seconds it says "playing". */
let playing = true;
const listening = () => playing;
/** Five minutes: the loop accumulates that long before it pays. */
const fiveMinutes = async () => { await vi.advanceTimersByTimeAsync(5 * 60000 + 50); };

beforeEach(() => {
  vi.useFakeTimers();
  playing = true;
  wallet.answer = "paid";
  lnurl.invoice = exact;
  useV4VStore.setState({ currentEpisodeSats: 0, unconfirmedSats: 0, lastFailure: null, capReachedReason: null, perEpisodeCap: 0, weeklyBudget: 0, history: [] });
  useToastStore.setState({ toasts: [] });
  vi.mocked(payInvoiceViaNWC).mockClear();
});
afterEach(() => { stopStreaming(); vi.useRealTimers(); });

describe("streaming: what is counted", () => {
  it("counts a payment the wallet confirmed", async () => {
    const counted: number[] = [];
    startStreaming(episode, 10, NWC, (sats) => counted.push(sats), listening);
    await fiveMinutes();
    expect(counted).toEqual([50]);
    expect(payInvoiceViaNWC).toHaveBeenCalledWith(NWC, "lnbc500000p1pvjluez");
    expect(useV4VStore.getState().currentEpisodeSats).toBe(50);
    expect(useV4VStore.getState().unconfirmedSats).toBe(0);
    expect(toasts()).toEqual([]);
  });

  // The sats left; the wallet was slow to say so. The counter stayed at zero
  // while 1-sat payments were arriving on the recipient's hub.
  it("counts a payment the wallet did not answer in time, and says it is unconfirmed", async () => {
    wallet.answer = "timeout";
    const counted: number[] = [];
    startStreaming(episode, 10, NWC, (sats) => counted.push(sats), listening);
    await fiveMinutes();
    expect(counted).toEqual([50]);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(50);
    expect(useV4VStore.getState().unconfirmedSats).toBe(50);
    expect(useV4VStore.getState().lastFailure).toBeNull();
    expect(toasts()).toEqual([]);
  });

  it("does not count a payment the wallet refused, and says so once per recipient", async () => {
    wallet.answer = "error";
    const counted: number[] = [];
    startStreaming(episode, 10, NWC, (sats) => counted.push(sats), listening);
    await fiveMinutes();
    expect(counted).toEqual([]);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(0);
    expect(useV4VStore.getState().lastFailure).toMatchObject({ recipient: "Host", reason: "Insufficient balance" });
    expect(toasts()).toEqual(["Couldn't pay Host: Insufficient balance. Streaming goes on."]);
    // The toast has closed itself by the next payment; it is not said again.
    useToastStore.setState({ toasts: [] });
    await fiveMinutes();
    expect(toasts()).toEqual([]);
    expect(useV4VStore.getState().lastFailure?.at).toBeTruthy();
  });

  it("does not count a request no relay took", async () => {
    wallet.answer = "unpublished";
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(useV4VStore.getState().currentEpisodeSats).toBe(0);
    expect(useV4VStore.getState().lastFailure?.reason).toContain("Not enough relays");
  });

  it("says when no invoice came, without asking the wallet", async () => {
    lnurl.invoice = () => null;
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(payInvoiceViaNWC).not.toHaveBeenCalled();
    expect(useV4VStore.getState().lastFailure?.reason).toBe("no invoice came from host@pay.example");
    expect(toasts()).toHaveLength(1);
  });

  // The wallet pays what the invoice says, not what was asked for. Until October 2026 a server
  // could ask for any amount, and the caps counted the sats asked for, not the sats paid.
  it("does not pay an invoice for another amount than it asked for, and says what it asked for", async () => {
    lnurl.invoice = (msats, host) => exact(msats * 10, host);
    const counted: number[] = [];
    startStreaming(episode, 10, NWC, (sats) => counted.push(sats), listening);
    await fiveMinutes();
    expect(payInvoiceViaNWC).not.toHaveBeenCalled();
    expect(counted).toEqual([]);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(0);
    expect(useV4VStore.getState().lastFailure?.reason).toBe("the invoice from host@pay.example asks for 500 sats, not 50 sats");
    expect(toasts()).toEqual(["Couldn't pay Host: the invoice from host@pay.example asks for 500 sats, not 50 sats. Streaming goes on."]);
  });

  it("does not pay an invoice that names no amount, which would let the wallet choose", async () => {
    lnurl.invoice = () => "lnbc1pvjluez";
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(payInvoiceViaNWC).not.toHaveBeenCalled();
    expect(useV4VStore.getState().lastFailure?.reason).toBe("the invoice from host@pay.example names no amount");
  });

  it("starts each episode with a clean slate", async () => {
    wallet.answer = "error";
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(toasts()).toHaveLength(1);
    stopStreaming();
    useToastStore.setState({ toasts: [] });
    startStreaming(episode, 10, NWC, () => {}, listening);
    expect(useV4VStore.getState().lastFailure).toBeNull();
    await fiveMinutes();
    expect(toasts()).toHaveLength(1);
  });
});

describe("streaming: one round at a time", () => {
  it("does not start the next round while a wallet is still being waited for", async () => {
    let finish: (v: string) => void = () => {};
    vi.mocked(payInvoiceViaNWC).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(payInvoiceViaNWC).toHaveBeenCalledTimes(1);
    // Five more minutes pass with the wallet silent: no second round, and nothing counted.
    await fiveMinutes();
    expect(payInvoiceViaNWC).toHaveBeenCalledTimes(1);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(0);
    finish("preimage");
    await vi.advanceTimersByTimeAsync(10);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(50);
  });
});

describe("streaming: a slow round", () => {
  // Codex on #276: a round paid over ten minutes of listening sent everything that had piled
  // up and took 300 seconds off the clock, so the next round had the time and no sats, and
  // stopped with "cap reached" with no limit set.
  it("pays what piled up one round at a time, and does not read a slow round as a limit", async () => {
    let finish: (v: string) => void = () => {};
    vi.mocked(payInvoiceViaNWC).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    await vi.advanceTimersByTimeAsync(12 * 60 * 1000);
    finish("preimage");
    await vi.advanceTimersByTimeAsync(3000);
    expect(useV4VStore.getState().capReachedReason).toBeNull();
    // The slow round's 50, then the twelve minutes while it was paid, five minutes at a time.
    expect(useV4VStore.getState().currentEpisodeSats).toBe(150);
    expect(useV4VStore.getState().round).toMatchObject({ sats: 50, paying: false });
    await fiveMinutes();
    expect(useV4VStore.getState().currentEpisodeSats).toBe(200);
    expect(useV4VStore.getState().capReachedReason).toBeNull();
  });
});

describe("streaming: the clock is listening time", () => {
  // Until December 2026 the loop was a one-minute interval that never asked the player:
  // a paused episode went on paying until a cap stopped it.
  it("pays nothing while the episode is paused, and goes on where it stopped", async () => {
    startStreaming(episode, 10, NWC, () => {}, listening);
    await vi.advanceTimersByTimeAsync(2 * 60000);
    playing = false;
    await vi.advanceTimersByTimeAsync(30 * 60000);
    expect(payInvoiceViaNWC).not.toHaveBeenCalled();
    expect(useV4VStore.getState().round).toMatchObject({ listened: 120, paying: false });
    playing = true;
    await vi.advanceTimersByTimeAsync(3 * 60000 + 50);
    expect(payInvoiceViaNWC).toHaveBeenCalledTimes(1);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(50);
  });

  it("says where the round stands, for the countdown, and nothing once stopped", async () => {
    startStreaming(episode, 10, NWC, () => {}, listening);
    expect(useV4VStore.getState().round).toEqual({ listened: 0, length: 300, sats: 50, paying: false, limit: null });
    await vi.advanceTimersByTimeAsync(28000);
    expect(useV4VStore.getState().round).toMatchObject({ listened: 28 });
    await vi.advanceTimersByTimeAsync(272000 + 50);
    // The round went out and the next one starts from zero.
    expect(useV4VStore.getState().round).toMatchObject({ listened: 0, paying: false });
    stopStreaming();
    expect(useV4VStore.getState().round).toBeNull();
  });

  it("keeps counting the minutes listened while a round is being paid", async () => {
    let finish: (v: string) => void = () => {};
    vi.mocked(payInvoiceViaNWC).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    startStreaming(episode, 10, NWC, () => {}, listening);
    await fiveMinutes();
    expect(useV4VStore.getState().round).toMatchObject({ paying: true });
    await fiveMinutes();
    finish("preimage");
    await vi.advanceTimersByTimeAsync(1000);
    // The five minutes listened during the slow payment are paid for, not dropped.
    expect(payInvoiceViaNWC).toHaveBeenCalledTimes(2);
    expect(useV4VStore.getState().currentEpisodeSats).toBe(100);
  });
});

describe("boost", () => {
  it("counts what was paid or sent, and reports what was not", async () => {
    wallet.answer = "timeout";
    expect(await boost(episode, 21, NWC)).toBe(21);
    wallet.answer = "error";
    expect(await boost(episode, 21, NWC)).toBe(0);
    expect(useV4VStore.getState().lastFailure?.reason).toBe("Insufficient balance");
  });

  // `pr` is JSON from the recipient's server. Read as a string, a number threw out of the round,
  // the Boost button stayed busy and the recipients after it were never paid.
  it("takes an answer that is not an invoice for no invoice, and pays the next recipient", async () => {
    const two = {
      ...episode,
      value: [{ name: "Bad", address: "x@bad.example", split: 50 }, { name: "Good", address: "y@good.example", split: 50 }],
    } as unknown as PodcastEpisode;
    lnurl.invoice = ((msats: number, host: string) => (host === "bad.example" ? 5 : exact(msats, host))) as unknown as InvoiceFor;
    expect(await boost(two, 20, NWC)).toBe(10);
    expect(payInvoiceViaNWC).toHaveBeenCalledTimes(1);
    expect(useV4VStore.getState().lastFailure).toMatchObject({ recipient: "Bad", reason: "no invoice came from x@bad.example" });
  });

  it("does not pay an invoice for another amount", async () => {
    lnurl.invoice = (msats, host) => exact(msats * 10, host);
    expect(await boost(episode, 21, NWC)).toBe(0);
    expect(payInvoiceViaNWC).not.toHaveBeenCalled();
    expect(useV4VStore.getState().lastFailure?.reason).toBe("the invoice from host@pay.example asks for 210 sats, not 21 sats");
  });
});

describe("streaming: the limits", () => {
  const paidSats = () =>
    vi.mocked(payInvoiceViaNWC).mock.calls.reduce((sum, [, invoice]) => sum + Number(/^lnbc(\d+)p/.exec(invoice)![1]) / 10000, 0);
  const nine = {
    ...episode,
    value: Array.from({ length: 9 }, (_, i) => ({ name: `R${i}`, address: `r${i}@pay.example`, split: i === 0 ? 60 : 5 })),
  } as unknown as PodcastEpisode;

  it("cuts a round to what the per-episode cap leaves, says so in the countdown, then stops", async () => {
    useV4VStore.setState({ perEpisodeCap: 10, weeklyBudget: 100 });
    const counted: number[] = [];
    startStreaming(nine, 5, NWC, (sats) => counted.push(sats), listening);
    expect(useV4VStore.getState().round).toMatchObject({ sats: 10, limit: "episode" });
    await fiveMinutes();
    expect(paidSats()).toBe(10);
    expect(counted.reduce((a, b) => a + b, 0)).toBe(paidSats());
    await vi.advanceTimersByTimeAsync(60000);
    expect(useV4VStore.getState().capReachedReason).toBe("Per-episode cap reached");
    expect(useV4VStore.getState().round).toBeNull();
  });

  it("keeps the per-episode cap when streaming is switched off and on", async () => {
    useV4VStore.setState({ perEpisodeCap: 10 });
    startStreaming(episode, 1, NWC, () => {}, listening);
    await fiveMinutes();
    expect(paidSats()).toBe(5);
    stopStreaming();
    startStreaming(episode, 10, NWC, () => {}, listening);
    expect(useV4VStore.getState().round).toMatchObject({ sats: 5, limit: "episode" });
    await fiveMinutes();
    expect(paidSats()).toBe(10);
  });

  it("counts the episode playing against the weekly budget, before streaming stops", async () => {
    useV4VStore.setState({ weeklyBudget: 30 });
    startStreaming(episode, 5, NWC, () => {}, listening);
    await fiveMinutes();
    expect(useV4VStore.getState().weeklySpent()).toBe(25);
    expect(useV4VStore.getState().round).toMatchObject({ sats: 5, limit: "week" });
    await fiveMinutes();
    expect(paidSats()).toBe(30);
    await vi.advanceTimersByTimeAsync(60000);
    expect(useV4VStore.getState().capReachedReason).toBe("Weekly budget reached");
  });

  it("says a round is the last one when it takes exactly what is left", async () => {
    useV4VStore.setState({ perEpisodeCap: 25 });
    startStreaming(nine, 5, NWC, () => {}, listening);
    expect(useV4VStore.getState().round).toMatchObject({ sats: 25, limit: "episode" });
  });

  it("does not start when the episode has had its cap, and says why at once", async () => {
    useV4VStore.setState({ perEpisodeCap: 10, history: [{ episodeGuid: "ep1", episodeTitle: "Episode", showTitle: "Show", satsStreamed: 25, satsBoosted: 0, recipients: [], timestamp: Date.now() }] });
    expect(startStreaming(episode, 5, NWC, () => {}, listening)).toBe(-1);
    expect(useV4VStore.getState().capReachedReason).toBe("Per-episode cap reached");
    expect(useV4VStore.getState().round).toBeNull();
    expect(toasts()).toEqual(["Per-episode cap reached"]);
  });

  it("stops within a second once a boost spends the weekly budget", async () => {
    useV4VStore.setState({ weeklyBudget: 50 });
    startStreaming(episode, 5, NWC, () => {}, listening);
    await vi.advanceTimersByTimeAsync(10000);
    await boost(episode, 50, NWC);
    await vi.advanceTimersByTimeAsync(1000);
    expect(useV4VStore.getState().capReachedReason).toBe("Weekly budget reached");
  });

  it("records one history entry per session, as it pays", async () => {
    startStreaming(episode, 1, NWC, () => {}, listening);
    await fiveMinutes();
    await fiveMinutes();
    const history = useV4VStore.getState().history;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ episodeGuid: "ep1", satsStreamed: 10 });
    stopStreaming();
    expect(useV4VStore.getState().history).toHaveLength(1);
  });
});

describe("boost: the history", () => {
  it("writes a paid boost to the history, where the weekly budget counts it", async () => {
    useV4VStore.setState({ weeklyBudget: 100 });
    const paid = await boost(episode, 21, NWC);
    expect(paid).toBe(21);
    expect(useV4VStore.getState().history[0]).toMatchObject({ episodeGuid: "ep1", satsBoosted: 21, satsStreamed: 0 });
    expect(useV4VStore.getState().weeklyRemaining()).toBe(79);
    expect(useV4VStore.getState().episodeSpent("ep1")).toBe(0);
  });

  it("writes nothing when nothing was paid", async () => {
    wallet.answer = "error";
    await boost(episode, 21, NWC);
    expect(useV4VStore.getState().history).toEqual([]);
  });
});

describe("splitRound", () => {
  it("pays exactly the round, and carries what each recipient is owed to the next", () => {
    const shares = [0.6, ...Array(8).fill(0.05)];
    const first = splitRound(10, shares, Array(9).fill(0));
    expect(first.pay).toEqual([6, 1, 1, 1, 1, 0, 0, 0, 0]);
    const second = splitRound(10, shares, first.owed);
    expect(second.pay).toEqual([6, 0, 0, 0, 0, 1, 1, 1, 1]);
    // Over the two rounds every small share got exactly its 1 sat, and the large one its 12.
    expect(first.pay.map((p, i) => p + second.pay[i])).toEqual([12, 1, 1, 1, 1, 1, 1, 1, 1]);
  });
});
