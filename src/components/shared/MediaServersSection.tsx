import { useEffect, useRef, useState } from "react";
import { useUserStore, useCanSign } from "../../stores/user";
import { useMediaServersStore } from "../../stores/mediaServers";
import { useToastStore } from "../../stores/toast";
import { forThisAccount } from "../../lib/toastActions";
import { readServerAddress, type MediaServer } from "../../lib/mediaServers";
import { BUILT_IN_HOST } from "../../lib/upload";
import { Button } from "./Button";
import { Switch } from "./Switch";

function ServerRow({ server, first, removeId, onFirst, onRemove }: {
  server: MediaServer;
  /** The one tried first, and there are others. */
  first: boolean;
  removeId: string;
  /** Absent for an account that cannot change the list. */
  onFirst?: () => void;
  onRemove?: () => void;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 border border-border text-ui rounded-lg">
      <span className="text-text font-mono break-words flex-1 min-w-40">{server.host}</span>
      {server.skipped && <span className="text-text-muted text-caption">Skipped: {server.skipped}</span>}
      {first && <span className="text-text-muted text-caption">First choice</span>}
      {onFirst && <Button variant="ghost" size="sm" onClick={onFirst} aria-label={`Make ${server.host} first`}>Make first</Button>}
      {onRemove && <Button id={removeId} variant="ghost" tone="danger" size="sm" onClick={onRemove} aria-label={`Remove ${server.host}`}>Remove</Button>}
    </li>
  );
}

/**
 * Where attached files go: the account's own Blossom servers, read from and
 * published to its public list (kind 10063), and whether the built-in
 * services may step in. See `stores/mediaServers.ts`.
 */
export function MediaServersSection() {
  const pubkey = useUserStore((s) => s.pubkey);
  const canSign = useCanSign();
  const { servers, builtInToo, listOutcome, unconfirmed, listFor, changeServers, setBuiltInToo, checkList, loadServers } = useMediaServersStore();
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const asking = async (read: () => Promise<void>) => {
    setChecking(true);
    try { await read(); } finally { setChecking(false); }
  };
  const check = (account: string) => asking(() => loadServers(account));
  // Asked for each time this opens: another app may have changed the list since. Not while the first read is still on its way.
  useEffect(() => {
    if (!pubkey) return;
    const s = useMediaServersStore.getState();
    if (s.listFor !== pubkey || s.listOutcome !== "pending") void check(pubkey);
  }, [pubkey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pubkey || listFor !== pubkey) return null;

  const add = () => {
    const reading = readServerAddress(typed);
    if ("problem" in reading) { setProblem(reading.problem); return; }
    if (servers.some((s) => s.url === reading.url)) { setProblem("That server is already on your list."); return; }
    changeServers({ add: reading.url });
    setTyped("");
    setProblem(null);
  };

  const remove = (server: MediaServer) => {
    const order = servers.map((s) => s.url);
    changeServers({ remove: server.url });
    // The pressed button is gone with its row.
    field.current?.focus({ preventScroll: true });
    useToastStore.getState().addToast(`Removed ${server.host} from your media servers.`, "info", {
      key: "mediaServers:removed",
      action: forThisAccount("Undo", () => {
        // Back in its place, unless the list was changed since: a server made first meanwhile stays first.
        const now = useMediaServersStore.getState().servers.map((s) => s.url);
        const untouched = now.join("\n") === order.filter((url) => url !== server.url).join("\n");
        changeServers(untouched ? { restore: server.url, order } : { add: server.url });
      }, pubkey),
    });
  };

  const removeId = (url: string) => `remove-media-server-${url}`;
  const putFirst = (server: MediaServer) => {
    changeServers({ first: server.url });
    // "Make first" leaves the row with the press; the keyboard stays on the row.
    requestAnimationFrame(() => document.getElementById(removeId(server.url))?.focus({ preventScroll: true }));
  };

  const unread = listOutcome === "unreachable" || listOutcome === "error";
  const own = servers.length > 0;
  // The first one Vega can use: an http:// server from another app may stand before it.
  const first = servers.find((s) => !s.skipped)?.url;

  let where = `Files you attach go to ${BUILT_IN_HOST}. If you have a Blossom server, add it and they go there instead.`;
  if (unconfirmed !== "no") where = "Vega kept this list from an earlier version, and none of your relays has returned it. Files you attach are not uploaded until you have checked it.";
  else if (first) where = `Files you attach go to ${servers.length > 1 ? "the first server here. If it does not take one, Vega tries the next" : "your server"}.`;
  else if (own) where = `Vega cannot upload to ${servers.length > 1 ? "any server" : "the server"} on your list, so files you attach ${builtInToo ? `go to ${BUILT_IN_HOST}` : "are not uploaded"}. Add a server with an https address.`;

  return (
    <section>
      <h3 className="text-micro font-medium uppercase tracking-widest mb-2 text-text-dim">Media uploads</h3>
      <p className="text-text-muted text-caption mb-3">
        {where}{unconfirmed === "no" && " The list is public on Nostr, so your other apps can use it too."}
      </p>

      {(checking || listOutcome === "pending") && !own && (
        <p role="status" className="text-text-muted text-caption mb-3">Asking your relays for your list…</p>
      )}
      {unread && !checking && (
        <div className="flex flex-wrap items-center gap-3 mb-3">
          <p className="text-text-muted text-caption flex-1 min-w-48">Not all your relays answered, so servers you added in another app may be missing here.</p>
          <Button size="sm" onClick={() => void check(pubkey)}>Ask again</Button>
        </div>
      )}

      {unconfirmed === "ask" && (
        <Button size="sm" className="mb-3" busy={checking} onClick={() => void asking(checkList)}>Check the list</Button>
      )}

      {own && (
        <ol aria-label="Your media servers" className="space-y-1 mb-3">
          {servers.map((server) => (
            <ServerRow
              key={server.url}
              server={server}
              first={servers.length > 1 && server.url === first}
              removeId={removeId(server.url)}
              onFirst={canSign && !server.skipped && server.url !== first ? () => putFirst(server) : undefined}
              onRemove={canSign ? () => remove(server) : undefined}
            />
          ))}
        </ol>
      )}

      {canSign ? (
        <>
          <div className="flex gap-2">
            <input
              ref={field}
              value={typed}
              onChange={(e) => { setTyped(e.target.value); setProblem(null); }}
              onKeyDown={(e) => { if (e.key === "Enter") add(); }}
              aria-label="Address of your Blossom server"
              aria-invalid={problem !== null}
              aria-describedby={problem ? "media-server-problem" : undefined}
              placeholder="https://media.example.com"
              spellCheck={false}
              className="flex-1 min-w-0 bg-bg border border-border-strong px-3 py-1.5 text-text text-ui font-mono focus:outline-none focus:border-accent placeholder:text-text-dim rounded-lg"
            />
            <Button onClick={add}>Add server</Button>
          </div>
          {problem && <p id="media-server-problem" role="alert" className="text-danger text-caption mt-1">{problem}</p>}
        </>
      ) : (
        <p className="text-text-muted text-caption">Sign in with your key to change this list.</p>
      )}

      {own && (
        <>
          <p className="text-text-muted text-caption mt-3">
            A Blossom server keeps each file exactly as you send it. A photo from a phone can include the place it was taken.
          </p>
          {canSign && (
            <Switch
              checked={builtInToo}
              onChange={setBuiltInToo}
              label="Use the built-in service if my servers fail"
              hint={`A file none of your servers takes then goes to ${BUILT_IN_HOST}. When this is off, the upload stops and Vega says why. This setting is for this computer.`}
              className="mt-3"
            />
          )}
        </>
      )}
    </section>
  );
}
