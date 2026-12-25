import type { ListResult } from "../lib/nostr";
import { confirmedByOwner, isUnconfirmed, oldEntries, onlyOld, startedEmpty, surelyNone, withOldAdded, withoutOld, type ListChanges, type ListSnapshot } from "../lib/lists";
import type { ListQuestion } from "./listQuestion";

/** Where a store keeps one account's list: the relays' as last read, and what was changed here since. */
export interface KeptList {
  base: () => ListSnapshot | null;
  changes: () => ListChanges;
  saveBase: (base: ListSnapshot) => void;
  saveChanges: (changes: ListChanges) => void;
}

/**
 * The review of the mute list or the bookmarks (`stores/listQuestion.ts`), of
 * either or both of: a saved list no relay has returned, and entries an
 * earlier version kept as added here. With a list the relays have, only those
 * entries are asked about.
 *
 * The answer looks at what is kept by then: a relay can return the list
 * meanwhile, and it is never replaced.
 */
export function savedListQuestion(
  list: "mutes" | "bookmarks", account: string, read: ListResult, kept: KeptList,
  holds: (list: { tags: string[][]; content: string }) => Pick<ListQuestion, "holds" | "people">,
  done: () => void,
): ListQuestion {
  const base = kept.base();
  const old = oldEntries(kept.changes(), base?.tags ?? []);
  const additions = base !== null && base.createdAt > 0;
  // What is on the relays' list is not in the question: removed there before the answer, it stays removed.
  const asked = additions ? old : oldEntries(kept.changes(), []);
  return {
    list, account, additions,
    ...holds(additions ? { tags: old, content: "" } : { tags: [...(base?.tags ?? []), ...old], content: base?.content ?? "" }),
    mayStartEmpty: additions || surelyNone(read),
    silent: read.status === "none" ? read.down : undefined,
    notNow: "your change is kept on this computer and is not published yet.",
    stands: () => isUnconfirmed(kept.base()) || oldEntries(kept.changes(), kept.base()?.tags ?? []).length > 0,
    use: () => {
      const now = kept.base();
      if (isUnconfirmed(now)) kept.saveBase(confirmedByOwner(now));
      kept.saveChanges(withOldAdded(onlyOld(kept.changes(), asked)));
      done();
    },
    startEmpty: () => {
      if ((kept.base()?.createdAt ?? 0) === 0) kept.saveBase(startedEmpty());
      kept.saveChanges(withoutOld(kept.changes()));
      done();
    },
  };
}
