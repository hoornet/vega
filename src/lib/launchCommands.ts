import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useUIStore } from "../stores/ui";
import { useToastStore, goToView } from "../stores/toast";
import { debug } from "./debug";
import { MODAL_SELECTOR } from "./escapeKey";
import { unsentTextNotice } from "./unsentText";
import { readNostrReference, openNostrReference, type NostrReference } from "./nostrLinks";
import { useNotificationsStore } from "../stores/notifications";
import { currentAccount } from "./currentAccount";
import type { NotificationTarget } from "./notifications";

/**
 * How long `vega --compose` waits for a compose box that is not there yet. On a cold start the box
 * mounts once the session is restored, and a remote signer is given up to half a minute for that.
 */
export const COMPOSE_HOLD_MS = 60_000;

/**
 * What a launch of Vega asked for (`src-tauri/src/launch.rs`): `vega --compose` is
 * "compose", and a `nostr:` link is `{ open: "nostr:…" }`. A second launch hands its command
 * line to the running Vega and exits, so this is how a bar button, a keybinding, a script or a
 * link clicked in another app asks Vega for something. A click on a desktop notification comes the
 * same way, as `{ notification: … }`.
 */
export type LaunchCommand = "compose" | { open: string } | { notification: NotificationTarget };

/** The toast that stands for one link, from "Opening…" to what became of it. */
const LINK_TOAST = "launch:link";

let ready = false;
let waitingLink: string | null = null;
let latestLink = 0;

/**
 * Says that the app is past onboarding, and opens the link that was waiting for it, if any. Until
 * then a link waits, the newest one: someone may install Vega because they clicked a `nostr:` link,
 * and should land on what they clicked once they have a key. App calls this.
 */
export function launchCommandsReady(): void {
  ready = true;
  const link = waitingLink;
  waitingLink = null;
  if (link) openLinkFromOutside(link);
}

/** Why something from outside (`what`) cannot open now: an open dialog or text not sent yet (as for `--compose`), or null. */
function heldBack(what: string, then: string): string | null {
  if (document.querySelector(MODAL_SELECTOR)) {
    return `A dialog is open, so Vega didn't open ${what}. Close it, then ${then}.`;
  }
  return unsentTextNotice(what);
}
const linkHeldBack = () => heldBack("the link", "open the link again");
const notificationHeldBack = () => heldBack("the notification", "find it in Notifications or Messages");

/**
 * Opens a `nostr:` link handed over from outside: what it names, never more (`openNostrReference`).
 * An open dialog and text not sent yet hold it, as they hold `--compose`, with a toast that says
 * so, since the click happened in another window. They are asked again once the lookup is done,
 * right before anything moves: a reply begun while "Opening the link…" was up would otherwise be
 * lost. A newer link wins over a lookup still running.
 */
export function openLinkFromOutside(link: string): void {
  if (!ready) {
    waitingLink = link;
    return;
  }
  const toasts = useToastStore.getState();
  const held = linkHeldBack();
  if (held) {
    toasts.addToast(held, "info", { autoCloseMs: 6000, key: LINK_TOAST });
    return;
  }
  const reference = readNostrReference(link);
  if (!reference) {
    toasts.addToast("Vega can't open that link. It opens links to people, notes and articles.", "error", { key: LINK_TOAST });
    return;
  }
  openReference(reference, linkHeldBack, "the link");
}

/** Opens what a reference names, once found, unless `held` says otherwise by then or something newer was asked for. */
function openReference(reference: NostrReference, held: () => string | null, what: string, opened?: () => void): void {
  const toasts = useToastStore.getState();
  const mine = ++latestLink;
  const newest = () => mine === latestLink;
  if (reference.kind !== "profile") toasts.addToast(`Opening ${what}…`, "info", { autoCloseMs: 15_000, key: LINK_TOAST });
  openNostrReference(reference, () => newest() && held() === null)
    .then((outcome) => {
      if (outcome.status === "superseded") {
        // Not superseded but held back: say why, as before the lookup.
        const heldNow = newest() ? held() : null;
        if (heldNow) useToastStore.getState().addToast(heldNow, "info", { autoCloseMs: 6000, key: LINK_TOAST });
        return;
      }
      if (outcome.status === "opened") {
        useToastStore.getState().removeByKey(LINK_TOAST);
        opened?.();
        return;
      }
      const where = outcome.hintsUnasked
        ? " The link names other relays, which Vega asks only with Relay reach on."
        : "";
      useToastStore.getState().addToast(
        `Couldn't find that ${outcome.what} on your relays.${where}`,
        "error",
        { key: LINK_TOAST, ...(outcome.hintsUnasked ? { action: { label: "Relays", run: goToView("relays") } } : {}) },
      );
    })
    .catch((err) => {
      debug.warn("[launch] could not open a reference:", err);
      if (newest()) useToastStore.getState().addToast(`Couldn't open ${what}.`, "error", { key: LINK_TOAST });
    });
}

/**
 * Opens what a clicked desktop notification was about: the note that mentioned you, the
 * conversation, the new follower, or Notifications for a zap. It is held as a link is, and belongs
 * to the account it was for: under another one it opens nothing and says so.
 */
export function openFromNotification(target: NotificationTarget): void {
  const toasts = useToastStore.getState();
  const say = (message: string) => { toasts.addToast(message, "info", { autoCloseMs: 6000, key: LINK_TOAST }); };
  if (target.account !== currentAccount()) return say("That notification was for another account. Switch to it to see what it was about.");
  const held = notificationHeldBack();
  if (held) return say(held);
  // Anything asked for before this is not wanted any more, a lookup still running included.
  latestLink++;
  toasts.removeByKey(LINK_TOAST);
  const ui = useUIStore.getState();
  switch (target.kind) {
    case "mention": {
      const id = target.id;
      if (!id || !target.pubkey) return;
      const note = useNotificationsStore.getState().notifications.find((e) => e.id === id);
      // Opened from its notification is seen, as much as looked at on the page. Only once it has opened.
      const seen = () => useNotificationsStore.getState().markRead(id);
      // Clicked twice: it is open already, and a second entry would make Back look like nothing.
      if (ui.currentView === "thread" && ui.selectedNote?.id === id) { seen(); return; }
      if (note) { ui.openThread(note); seen(); }
      else openReference({ kind: "note", id, author: target.pubkey, relays: [] }, () =>
        target.account === currentAccount() ? notificationHeldBack() : "That notification was for another account.", "the note", seen);
      return;
    }
    case "dm":
      if (target.pubkey) ui.openDM(target.pubkey);
      return;
    case "follower":
      if (!target.pubkey || (ui.currentView === "profile" && ui.selectedPubkey === target.pubkey)) return;
      ui.openProfile(target.pubkey);
      return;
    case "zap":
      ui.openView("notifications");
      return;
  }
}

export function runLaunchCommand(command: LaunchCommand): void {
  if (typeof command === "object") {
    if ("notification" in command) openFromNotification(command.notification);
    else if (typeof command.open === "string") openLinkFromOutside(command.open);
    return;
  }
  switch (command) {
    case "compose":
      // An open dialog is what needs the user: the window comes forward and nothing moves behind
      // the dialog, as the `n` shortcut is held back (useKeyboardShortcuts).
      if (document.querySelector(MODAL_SELECTOR)) return;
      // So does text not sent yet in a view the feed would replace: leaving would lose it, and the
      // request came from another window, where nobody could see it (src/lib/unsentText.ts).
      {
        const notice = unsentTextNotice();
        if (notice) {
          useToastStore.getState().addToast(notice, "info", { autoCloseMs: 6000, key: "launch:compose-held" });
          return;
        }
      }
      useUIStore.getState().requestComposeWhenReady(COMPOSE_HOLD_MS);
      break;
  }
}

/**
 * Runs what launches of Vega ask for: this launch's own command line, and every later
 * launch's. Rust keeps the commands in a queue and says when one arrives
 * (`launch-command`); the queue is taken at the start, again once the listener is in place
 * (a command that arrived in between was announced to nobody), and on every event.
 *
 * A command that was taken is run even if the listener has been stopped by then: running a
 * request twice (StrictMode mounts twice) is harmless, losing it is not.
 *
 * Returns a function that stops listening.
 */
export function listenForLaunchCommands(run: (command: LaunchCommand) => void = runLaunchCommand): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  const take = () => {
    invoke<LaunchCommand[]>("take_launch_commands")
      .then((commands) => { for (const command of commands ?? []) run(command); })
      .catch((err) => debug.warn("[launch] could not take the launch commands:", err));
  };
  listen("launch-command", take)
    .then((stop) => {
      if (stopped) stop();
      else { unlisten = stop; take(); }
    })
    // The browser dev harness has no event bridge.
    .catch((err) => debug.warn("[launch] no launch-command events:", err));
  take();
  return () => {
    stopped = true;
    unlisten?.();
  };
}
