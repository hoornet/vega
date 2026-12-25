import { useState } from "react";
import { Dialog } from "./Dialog";
import { Button } from "./Button";
import { useProfile } from "../../hooks/useProfile";
import { useListQuestionStore, type AskedList, type ListQuestion } from "../../stores/listQuestion";
import { BUILT_IN_HOST } from "../../lib/upload";
import { clipText, nameOf } from "../../lib/utils";

/** What the review says of each kind of list. */
const WORDS: Record<AskedList, { title: string; none: string; see?: string; empty?: string; additions?: { title: string; where: string } }> = {
  follows: { title: "Is this your follow list?", none: "a follow list" },
  mutes: { title: "Is this your mute list?", none: "a mute list", additions: { title: "Did you mute these people?", where: "Not on your mute list" } },
  bookmarks: { title: "Are these your bookmarks?", none: "bookmarks", see: "You can look at them under Bookmarks.", additions: { title: "Did you save these bookmarks?", where: "Not on your bookmark list" } },
  mediaServers: { title: "Are these your media servers?", none: "a list of media servers", empty: `Files you attach then go to ${BUILT_IN_HOST} until you add a server.` },
  podcasts: { title: "Are these your podcasts?", none: "podcast subscriptions", additions: { title: "Did you add these podcasts?", where: "Not on your podcast list" } },
};

/** Each name is a profile to ask for, so a long list starts with these, and shows the rest when asked. New entries stand at the end. */
const FIRST = 50;
const LAST = 10;

function PersonName({ pubkey }: { pubkey: string }) {
  const profile = useProfile(pubkey);
  return <li className="truncate max-w-full" title={pubkey}>{clipText(nameOf(profile, pubkey), 40)}</li>;
}

function Entries({ people, lines }: Pick<ListQuestion, "people" | "lines">) {
  const [all, setAll] = useState(false);
  const entries = people?.map((text) => ({ text, address: undefined })) ?? lines ?? [];
  if (entries.length === 0) return null;
  const between = all ? 0 : Math.max(0, entries.length - FIRST - LAST);
  const entry = ({ text, address }: { text: string; address?: string }, i: number) => {
    if (people) return <PersonName key={text} pubkey={text} />;
    return (
      <li key={i} className={`max-w-full break-words${address ? " basis-full" : ""}`}>
        {text}{address && <span className="block text-text-muted text-caption break-all">{address}</span>}
      </li>
    );
  };
  return (
    <div className="mb-3">
      <ul aria-label="Entries kept from an earlier version" tabIndex={0} className="flex flex-wrap gap-x-3 gap-y-1 max-h-40 overflow-y-auto px-3 py-2 bg-bg border border-border rounded-lg text-text text-ui">
        {between === 0 ? entries.map(entry) : (
          <>
            {entries.slice(0, FIRST).map(entry)}
            <li className="text-text-muted">… {between} more …</li>
            {entries.slice(-LAST).map((e, i) => entry(e, FIRST + between + i))}
          </>
        )}
      </ul>
      {between > 0 && <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAll(true)}>Show all {entries.length}</Button>}
    </div>
  );
}

/** "relay.example.com and nos.lol did not answer"; which they were is known only of those that were not connected. */
function silentRelays(urls: string[] = []): string {
  const names = urls.map((url) => url.replace(/^wss?:\/\//, "").replace(/\/$/, ""));
  if (names.length === 0) return "at least one did not answer";
  if (names.length > 3) return `${names.length} of your relays did not answer`;
  return `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]} did not answer`;
}

/** The review of a saved list. See `stores/listQuestion.ts`. */
export function ListQuestionDialog() {
  const question = useListQuestionStore((s) => s.question);
  const { close, answer } = useListQuestionStore.getState();
  if (!question) return null;
  const { title, none, see, empty, additions } = WORDS[question.list];
  const added = question.additions ? additions : undefined;

  let about = `The relays that answered do not have ${none} for you, and ${silentRelays(question.silent)}.`;
  if (question.mayStartEmpty) about = `None of your relays has ${none} for you.`;
  let copy = `Vega kept a copy from an earlier version and can't check that it is yours. It has ${question.holds}.`;
  let below = `Start empty removes this copy.${empty ? ` ${empty}` : ""}`;
  if (!question.mayStartEmpty) below = "You can start with an empty list once all your relays answer. If one is gone for good, remove it under Relays, share your relay list and restart Vega.";
  if (added) {
    about = `${added.where}, but kept on this computer by an earlier version: ${question.holds}.`;
    copy = "Vega can't check that you added them.";
    below = "Leave them out removes them from this computer.";
  }

  return (
    <Dialog title={added?.title ?? title} onClose={close}>
      <div className="p-4 text-body leading-relaxed">
        <p className="text-text-muted mb-3">
          {about} {copy}{see && ` ${see}`}
        </p>
        <Entries people={question.people} lines={question.lines} />
        <div className="flex flex-wrap gap-2 mb-3">
          <Button variant="primary" onClick={() => answer("use")}>{added ? "Add them" : "Use this list"}</Button>
          {question.mayStartEmpty && <Button onClick={() => answer("empty")}>{added ? "Leave them out" : "Start empty"}</Button>}
          <Button variant="ghost" onClick={close}>Not now</Button>
        </div>
        <p className="text-text-muted text-caption">
          {below} Not now: {question.notNow}
        </p>
      </div>
    </Dialog>
  );
}
