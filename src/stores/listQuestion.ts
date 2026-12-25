import { create } from "zustand";
import { useToastStore } from "./toast";
import { forThisAccount } from "../lib/toastActions";
import { stillAccount } from "../lib/currentAccount";

// "Is this your mute list?" The review of a saved list (`isUnconfirmed` in
// `lib/lists.ts`): use it, or start with an empty one.
//
// It is offered after a change to the list or an attached file, in a toast
// whose button opens it: the relays are asked first, which takes seconds, and
// a dialog that opened by itself then would land in the middle of whatever is
// being typed.

export type AskedList = "follows" | "mutes" | "bookmarks" | "mediaServers" | "podcasts";

export interface ListQuestion {
  list: AskedList;
  account: string;
  /** How much the list holds: "12 people". */
  holds: string;
  /** Who is in it, by key, to be shown by name. */
  people?: string[];
  /** What is in it, where that is text: servers, shows with the address of their feed. */
  lines?: { text: string; address?: string }[];
  /** The relays have a list, and this is about entries kept beside it by an earlier version. */
  additions?: boolean;
  /** Whether "Start empty" is offered: only after a complete check of the relays that found no list (`surelyNone`). */
  mayStartEmpty: boolean;
  /** The user's own relays that were not connected, where known. */
  silent?: string[];
  /** What "Not now" leaves behind. */
  notNow: string;
  /** Whether the review is still open: a relay can return the list meanwhile. */
  stands: () => boolean;
  use: () => void;
  startEmpty: () => void;
}

interface ListQuestionState {
  question: ListQuestion | null;
  open: (question: ListQuestion) => void;
  close: () => void;
  answer: (answer: "use" | "empty") => void;
}

const sayNothingToCheck = () =>
  useToastStore.getState().addToast("This list no longer needs checking.", "info");

export const useListQuestionStore = create<ListQuestionState>((set, get) => ({
  question: null,

  open: (question) => {
    if (question.stands()) set({ question });
    else sayNothingToCheck();
  },

  close: () => set({ question: null }),

  answer: (answer) => {
    const { question } = get();
    set({ question: null });
    if (!question || !stillAccount(question.account)) return;
    if (!question.stands()) { sayNothingToCheck(); return; }
    if (answer === "use") question.use();
    else if (question.mayStartEmpty) question.startEmpty();
  },
}));

/** The lists asked about since this account was signed in or switched to, as "<account> <list>". */
const asked = new Set<string>();
/** Whether it was said already, so that a list read again (a view opened, a silent relay asked again) does not repeat it. */
export const askedAlready = (list: AskedList, account: string): boolean => asked.has(`${account} ${list}`);
/** Another account is shown now: back on the first one, what still waits is said again. */
export const forgetAsked = (): void => asked.clear();

/** Say what did not happen, with the way to the question. `key` is the toast key the list's other failures use. */
export function askAboutList(question: ListQuestion, message: string, key: string): void {
  asked.add(`${question.account} ${question.list}`);
  useToastStore.getState().addToast(message, "error", {
    key,
    action: forThisAccount("Check the list", () => useListQuestionStore.getState().open(question), question.account),
  });
}

/** A relay returned this list: an open question about it has its answer. */
export function listReturned(list: AskedList, account: string): void {
  const { question, close } = useListQuestionStore.getState();
  if (question?.list === list && question.account === account) close();
}

/** Said after a change that waits for the review. `list` as in "your mute list". */
export const checkFirst = (list: string): string => `Not published yet: Vega needs you to check your ${list} first. The change is kept on this computer.`;

/** "1 person", "12 people". */
export const countOf = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Tags that say something about a list and are no entries of it. */
const ABOUT = new Set(["alt", "client", "title", "d"]);

/**
 * What a list holds, in words: the entries Vega shows (`shown`: how many, and
 * what one and several are called), and that there is more, which goes out
 * with it all the same. `named`: the tags `shown` speaks for.
 */
export function whatItHolds(list: { tags: string[][]; content: string }, named: string[], shown: [count: number, one: string, many: string][]): string {
  const others = list.tags.filter((t) => !named.includes(t[0]) && !ABOUT.has(t[0])).length;
  const parts = [...shown, [others, "other entry", "other entries"] as const].filter(([count]) => count > 0).map(([count, one, many]) => countOf(count, one, many));
  if (list.content !== "") parts.push("other content that Vega can't show");
  if (parts.length === 0) return "nothing that Vega can show";
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}
