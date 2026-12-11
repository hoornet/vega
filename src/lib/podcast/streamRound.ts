import type { StreamRound } from "../../stores/v4v";

/** Seconds of listening left before the round goes out. */
export function secondsLeft(round: StreamRound): number {
  return Math.max(0, round.length - round.listened);
}

/** How far the round is, 0 to 100. */
export function roundPercent(round: StreamRound): number {
  if (round.length <= 0) return 100;
  return Math.min(100, Math.round((round.listened / round.length) * 100));
}

/** "4:32", "0:07". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "4 minutes 32 seconds", "1 minute", "7 seconds": the clock read out. */
export function spokenDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(s / 60);
  const rest = s % 60;
  const parts: string[] = [];
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (rest > 0 || minutes === 0) parts.push(`${rest} ${rest === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

/** What the countdown says, in a sentence: paying now, waiting for the player, or how long to go. */
export function roundSentence(round: StreamRound, listening: boolean): string {
  if (round.paying) return "Paying this round now.";
  const sats = `${round.sats} ${round.sats === 1 ? "sat" : "sats"}`;
  // The last round a limit allows says so, or streaming stopping after it would come unannounced.
  const last = round.limit === "episode"
    ? " It is the last one your per-episode cap allows."
    : round.limit === "week" ? " It is the last one your weekly budget allows." : "";
  if (!listening) return `Next payment: ${sats}. The countdown waits while the episode is paused.${last}`;
  return `Next payment: ${sats} after ${spokenDuration(secondsLeft(round))} more listening.${last}`;
}

/** Why streaming stopped, and where the limit is changed. */
export function capSentence(reason: string, perEpisodeCap: number, weeklyBudget: number): string {
  const where = "Change it under Value 4 Value, Settings.";
  if (reason.startsWith("Per-episode")) return `Stopped: this episode has had the ${perEpisodeCap} sats your per-episode cap allows. ${where}`;
  return `Stopped: the ${weeklyBudget} sats of this week's budget are spent. ${where}`;
}
