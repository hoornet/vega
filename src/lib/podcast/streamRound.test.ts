import { describe, it, expect } from "vitest";
import { capSentence, clock, roundPercent, roundSentence, secondsLeft, spokenDuration } from "./streamRound";

const round = (listened: number, paying = false) => ({ listened, length: 300, sats: 50, paying, limit: null });

describe("the streaming countdown", () => {
  it("counts down the listening left in the round", () => {
    expect(secondsLeft(round(0))).toBe(300);
    expect(secondsLeft(round(28))).toBe(272);
    expect(secondsLeft(round(310))).toBe(0);
  });

  it("reads as a clock", () => {
    expect(clock(300)).toBe("5:00");
    expect(clock(272)).toBe("4:32");
    expect(clock(7)).toBe("0:07");
    expect(clock(-3)).toBe("0:00");
  });

  it("reads out in words", () => {
    expect(spokenDuration(272)).toBe("4 minutes 32 seconds");
    expect(spokenDuration(60)).toBe("1 minute");
    expect(spokenDuration(61)).toBe("1 minute 1 second");
    expect(spokenDuration(7)).toBe("7 seconds");
    expect(spokenDuration(0)).toBe("0 seconds");
  });

  it("fills from 0 to 100", () => {
    expect(roundPercent(round(0))).toBe(0);
    expect(roundPercent(round(150))).toBe(50);
    expect(roundPercent(round(400))).toBe(100);
  });

  it("says whether it is counting, waiting for the player or paying", () => {
    expect(roundSentence(round(28), true)).toBe("Next payment: 50 sats after 4 minutes 32 seconds more listening.");
    expect(roundSentence(round(28), false)).toBe("Next payment: 50 sats. The countdown waits while the episode is paused.");
    expect(roundSentence(round(300, true), true)).toBe("Paying this round now.");
    expect(roundSentence({ ...round(0), sats: 1 }, true)).toContain("1 sat after");
  });

  it("says when the round is the last a limit allows", () => {
    expect(roundSentence({ ...round(28), sats: 10, limit: "episode" }, true))
      .toBe("Next payment: 10 sats after 4 minutes 32 seconds more listening. It is the last one your per-episode cap allows.");
    expect(roundSentence({ ...round(28), limit: "week" }, false)).toContain("the last one your weekly budget allows");
  });

  it("says why streaming stopped, and where the limit is changed", () => {
    expect(capSentence("Per-episode cap reached", 10, 100)).toBe("Stopped: this episode has had the 10 sats your per-episode cap allows. Change it under Value 4 Value, Settings.");
    expect(capSentence("Weekly budget reached", 10, 100)).toContain("the 100 sats of this week's budget are spent");
  });
});
