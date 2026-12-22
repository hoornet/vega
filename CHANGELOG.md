# Changelog

> Note: entries for v0.12.10 through v0.13.1 live in the [GitHub Releases](https://github.com/hoornet/vega/releases) notes; this file resumes at v0.13.2. The release notes on GitHub are the richer record — this file is the summary.

## v0.17.5 — Check your saved lists (2026-12-22)

### Added
- A review of saved lists. When an earlier version saved the follow list, the mutes, the bookmarks, the media servers or the podcast subscriptions, and the relays that answer have no such list, the saved one is shown and nothing is published from it until its owner chooses "Use this list" or "Start empty". No file is uploaded while the media servers wait, to the built-in service either. The review is offered after a change to the list or an attached file, at the start when a change made here is waiting for it (once per session, or switch to the account), and in Settings for the media servers. A list a relay returns replaces the saved one and ends the review. "Start empty" needs an answer from every relay of the account, and the dialog names those that were not connected. Read-only accounts get no message about it (86b7bcf).
- Mutes, bookmarks and podcasts that an earlier version recorded as added here and had not published are kept and asked about too, with "Add them" and "Leave them out" when the relays have a list. Vega no longer publishes them by itself at the start (86b7bcf).

### Changed
- "The relays have no list" is remembered for one session, not across restarts. Until a relay has answered, a first list is not published, and no file goes to the built-in service unless the account allowed that in Settings (86b7bcf).
- Notifications and messages asked of the relays, and notifications loaded from and pruned in `vega.db`, share one time window (38c8239).

### Fixed
- A zap or a message is announced once when two polls overlap, and a new follower once when two relays return different versions of their contact list (38c8239).
- A relay at `ws://localhost:<port>` or `ws://127.0.0.1:<port>` in the relay list counts as the user's own when the follow, mute, bookmark and media server lists are read. It was taken for the built-in relay, so with no other relay connected Vega never concluded that there was no list yet: a first one could not be published, and no file was uploaded (86b7bcf).

## v0.17.4 — Shorter waits when a relay is down (2026-12-22)

### Changed
- Vega checks the id and signature of incoming events itself, with nostr-tools, and NDK does not check them again. NIP-17 messages are opened by Vega's own `openGiftWrap`, with stricter checks (a7f1510, ca22f61).
- At the first start of this version the caches in SQLite and localStorage are brought up to these checks. The app now loads from `bootstrap.tsx`, after the localStorage step (a7f1510).
- The start, a reconnect and a reset go on once every relay is connected, or once the first one other than the built-in relay is and the others have had 1.2 seconds, or as long again as the first one took, within the limits there were. NDK's `connect()` waits for every relay in the list, so one that was down held up fresh posts in Global for 15 seconds and in Following for four. On slow connections the reads of account lists, the own profile, podcast subscriptions and a writer's articles give the other relays more time the same way; they had a fixed 1.2 seconds (#311).
- A search relay that is down gets one second more once another has answered, or as long again as that answer took; it used to take the whole limit. One that is up keeps its time (#311).
- With the built-in relay on, its catch-up waits in the background for up to 15 seconds for the whole relay list, across a reset, and does not run when no other relay is connected (#311, #321).
- nostr.build is the only built-in upload service; files.sovbit.host and nostrimg.com are gone from the sequence. An upload with no media server of its own, or one allowed to fall back from them, stops with the reason when nostr.build fails (#310).

### Fixed
- Bunker login, the restore at startup and an account switch listen for the signer on the relays that connect within five seconds, and add the others afterwards, so one relay that is up is enough when the signer is on it. NDK sends `connect` only after its subscription's EOSE, which one relay alone never brought about. The same holds when the signer moves the connection to other relays. A subscription that comes up late no longer sends a `connect` for an attempt that has timed out (#319). Reported in #312.
- A `bunker://` link that names no relay is refused at once with the reason; it waited out two connection attempts and said to check the connection (#320).
- Back to the feed comes out on the note it left. On Linux (WebKitGTK) the rows of the hidden feed were measured as 0 high, which could move the list by several notes; hidden rows now keep their last height, or the estimate (#308).

### Maintenance
- nostr-tools is a direct dependency, pinned to 2.23.3, the version the lockfile already had (a7f1510).
- Tauri 2.13.1, which takes `chrono` 0.4 (RUSTSEC-2026-0543, in no build) out of the lockfile (#297).

## v0.17.3 — Your own media servers (2026-12-20)

### Added
- **Uploads to your own Blossom servers** (BUD-02; the account's kind 10063 list, BUD-03; BUD-11 upload tokens), in Settings → Account → Media uploads: Add server (an https address), Make first, Remove with Undo, and Ask again when the list could not be read. An address Vega cannot use is kept on the list and marked as skipped. Servers are tried in their order. Vega uses the built-in services when the list it knows is empty, or when "Use the built-in services if my servers fail" is on (per account, on this computer, off until turned on). If a listed server fails and the file goes elsewhere, a toast names the host it went to and why the listed servers did not take it. Vega checks that the SHA-256 in the server's answer matches the file, and uses the https address returned when it ends in the hash and an extension, or builds one on the chosen server. The list is published as the mute and bookmark lists are: built from the newest list the relays hold, and dated after it (#291). Requested in #250.
- **The first bunker login sends Vega's name and website** (`{name, url}`, the fourth field of `connect`), so signers that show it can name Vega instead of "Unknown". Not on a reconnect, and not for a link without a secret (#290). Reported in #257.

### Changed
- Uploads (#291):
  - The account is taken before the file picker opens, and the upload is signed only with that account's key (`signerFor`); it was signed with whatever key NDK held. The account is checked again before sending and before the address is added to the post.
  - A declined signature stops the upload; Vega used to send the file to the built-in services unsigned. A signature that takes too long also stops further attempts, and so does a signer's answer with no signature (#296). Vega leaves the authorization out only for the built-in services, when nobody is signed in or there is no key in hand.
  - The server list is read before the built-in services are used. With no relay answering, no list known here and no permission for the built-in services, a signed-in upload stops.
  - Redirects are not followed (`maxRedirections: 0`), for the built-in services too.
  - Each attempt has time limits (connecting, signing, and an answer within a minute plus the time the file takes at 25 KB a second); a JSON answer is read up to 64 KiB and 30 seconds. There were none.
  - The address a built-in service returns must be https, with no spaces and nothing that ends a Markdown link; what followed a line break in one went into the note.
  - Common failures are explained in Vega's words (`uploadProblem`); a service's own error can still appear inside them.
  - A file name with brackets or a line break no longer breaks the article's Markdown image.
- plugin-http's scope is `https://*:*`, HTTPS on any port; `https://**` allowed port 443 only (#291).
- An enabled proxy address is checked, trimmed, on save and on every read (#293). Newly refused: port 0, a SOCKS5 host containing `%` or letters outside ASCII, control characters, and more than 2,048 bytes; also an `http://` address with no port or with `:80`, which the old Settings form already would not save. A saved one leaves an updated Vega making no outside connections (see Fixed). Save valid settings and restart Vega to apply them to every connection.
- `SOCKS5://` is recognised in any letter case when the proxy is asked to look names up (`socks5h`) (#293).

### Fixed
- The follow list, relay list, mute list and bookmarks are signed with their account's key or not at all (`signerFor` and `signAs`, through `publishReplaceableList`, `publishContactList` and `publishRelayList`); they were signed with whatever key NDK held, which could be another account's, so one account's list could replace another's. A follow change made without the key is put back with a toast that says so. Follow, mute and bookmark lists are dated after the list they were built from, and the copy kept here carries the published date (#291, #293).
- Before publishing a profile or a podcast list, Vega checks that the event has a signature and names the expected account as its author (#293).
- Articles are signed as the account on screen, and refused with another account's key in hand (#293). An update goes out only as its writer: Edit records the writer in the draft (`ArticleDraft.author`), and `editRefusal` disables "Publish update" in the publish sheet, saying which account to use, and refuses in `publishArticle` before anything is signed. Edit returns to an existing draft when its writer and `d` tag match. A draft without a writer, from an earlier version, is taken only when its `d` tag and first publication date (`published_at`, else `created_at`) match the article's; otherwise Edit opens a separate draft, and such a draft cannot be published until Edit records its writer. When autosave recreates a missing edit draft, it keeps the article's `d` tag, publication date and writer; it made a new article's draft (#294).
- Saved proxy settings that cannot be used (a damaged or unreadable `proxy.json`, a link to a file that is not there, or a proxy that is on with an address that is not valid) stop Vega from making outside connections: the webview is built with a proxy that leads nowhere; plugin-http, the update check and the assistant (except to a model on this computer) send nothing; and a lasting toast at startup says why and offers Open Settings, where the proxy shows as on with no address. A `proxy.json` that could not be parsed was read as off. The file is now written beside itself, flushed and renamed over (#293).
- The compose box drops the height of the text just posted once it is empty (a layout effect, so the old height is never painted); while the focus stayed in the box it kept it until a click elsewhere or the next keystroke. The inline reply box drops it after a reply goes out; it never did. A post that fails keeps its text and height (#295).

### Maintenance
- zip 9.9.0 (GHSA-x8fh-wpvh-5g8w); only Windows builds contain it, through tauri-plugin-updater (#292).
- New topic rules: media uploads and Blossom servers, and the network proxy (#291, #293).

## v0.17.2 — Streaming that keeps to your limits (2026-12-14)

### Added
- **A countdown to the next streaming payment**, the time left in the player bar ("paused" while the episode is), and in its popover and on Value 4 Value also the sats, and whether a limit makes it the last one (#276).

### Changed
- **Post-quantum key exchange**: aws-lc-rs is rustls's process-wide provider, installed before anything connects, so the updater, the assistant and plugin-http offer `X25519MLKEM768` first and fall back to classical groups. The webview's connections, relays and the wallet among them, are not affected (#274).

### Fixed
- Streaming holds its clock while the player is paused; it ran on and went on paying (#276).
- Playing another episode, or audio from a note, ends the stream; it ran on and paid the first episode's recipients while the next one played. Auto-stream starts the next one's, also after a limit stopped the one before (#287).
- A round pays at most what the per-episode cap and the weekly budget leave; they were only checked before a round, which then went out in full. Streaming stops as soon as nothing is left, with the reason under the switch, which reads off (it stayed on) (#276).
- The per-episode cap counts every session of the episode in History; switching streaming off and on started it again. The weekly budget counts the episode playing and boosts, but does not hold a boost back. The "This episode" bar shows every session too (#276).
- A streaming round never pays more than its sats: they go one at a time to the recipient owed the most, and what a share is still owed carries to the next round. Shares were rounded one by one, at least 1 sat each, so nine equal recipients took 27 of 25 sats. Boosts still round that way (#276).
- Minutes listened while a round is being paid are counted; they were dropped (#276).
- History is written as each payment lands, one entry per session, and a boost is an entry of its own. It was written only when streaming was switched off, stopped by a limit or an audio error, or next started, so quitting could lose a session; boosts never were. The total on Value 4 Value no longer counts a finished session twice until Vega is restarted (#276).
- The player bar keeps a seek bar in a narrow window; it shrank to nothing and the episode's length ran into the speed button. The title gives way first (#288).
- On Linux, seeking in a playing episode left the play button on "…", and the first press did not pause (#289).
- The space bar pauses and plays right after a click on the seek or volume slider; it did nothing there (#289).
- serde_json 1.0.157 (RUSTSEC-2026-0650): crafted JSON could overflow the stack and end the process, reachable through the built-in relay on 127.0.0.1 and the replies of a model server set for the assistant (#278).

### Maintenance
- Tauri 2.13.0 with plugin-dialog 2.9, plugin-fs 2.8 and plugin-http 2.10; Linux on gtk 0.19, glib 0.22 and webkit2gtk 3, which ends the `glib` 0.18 and `proc-macro-error` advisories. Building needs Rust 1.94 (#286).
- rustls 0.23.48, sha2 0.11.3, marked 18.4.0, lucide-react 1.88.0, react-virtual 3.14.32, pin-project-lite 0.2.19, bumpalo 3.20.4, setup-node 7.2.0 (#263, #277, #279, #281, #283, #284, #285).
- `test.yml` gains a `rust-windows` job and runs the private-information check over every tracked file (#274, #275).
- CLAUDE.md keeps the core; every other topic is a rule in `.claude/rules/` (#275).

## v0.17.1 — A cleaner Global and Trending feed (2026-12-06)

### Fixed
- Global, Trending and the people-to-start-with list hide notes that are one unbroken base64 token of 200+ characters mixing upper case, lower case and digits (most of one account's posts were 400–500 characters, a third of Global on large relays; the old rule wanted 500+) and apps' encrypted messages (`scheme:base64:base64…`, NIP-04's `…?iv=…`). Following keeps the narrow rules (#271). Reported in #257.
- A note starting with `[` is hidden only when it is JSON or a bracketed label followed by a JSON object; every such note was hidden before, the user's own included (#272).
- Cashu tokens and payment requests are exempt from every payload rule; a token over 500 characters was hidden on every tab (#273).

### Maintenance
- DOMPurify 3.5.0 (#267); its advisory did not apply, but source builds printed it.
- `winget.yml` runs `wingetcreate` v1.28.1.0, checked against its SHA-256, with a dry-run mode (#270).

## v0.17.0 — Vega from outside the window (2026-12-05)

### Added
- **One Vega at a time.** A second launch hands its command line to the running Vega over the session bus and exits (tauri-plugin-single-instance 2.5.5); it used to start a second complete Vega, with a second database connection and a built-in relay that could not bind its port (#185, #244).
- **`vega --compose`** brings Vega forward with the compose box focused, whether Vega was open, in the tray or not running (a cold start waits up to a minute for the box). An open dialog or unsent text outside the home feed holds it back with a toast (#185).
- **Start Vega when I log in** (Settings → Notifications): a login entry starts Vega with `--hidden`, the window built hidden and the page running as behind the tray. Not in development builds or the Flatpak, which say why; an entry the desktop switched off reads as off (#236).
- **`nostr:` links open in Vega**: a person, a note or a NIP-23 article, from a browser or any app. Every package claims the scheme (the Windows installer registers Vega as its handler); a link only opens, never publishes or signs; relay hints are asked only with Relay reach on, at most three public `wss://` hosts. Search opens a pasted `nevent` or `naddr` the same way (#237).
- **Mention suggestions**: `@` and a few letters in the compose box, a reply or an article comment suggest people, follows first, then the search relays; the pick is written as `nostr:npub1…` and the box names who is mentioned (#240).
- **The assistant** (off by default, Settings → Assistant): `@vega` at the start of a note, a reply or a comment asks a model (Ollama, Claude or an OpenAI-compatible server) about what is on screen and streams a draft under the box. It never publishes; text starting with `@vega` is refused at publish while it is on. Keys live in the keychain under `vega-assistant` and go only to the address they were saved for; Vega asks before sending to a cloud model. Nothing by a muted person goes to the model, an open article or profile included (#238, #249).
- **Message requests**: conversations with people you don't follow and never wrote to are listed apart, collapsed, uncounted and (once Messages has sorted them on this computer) unannounced, without loading their pictures; answering moves them to your messages. A request offers Mute, as does the bar of every other conversation; muted people are left out of Messages and never announced (#241).
- **A click on a desktop notification opens what it was about** and marks a mention read (Linux and Windows). An open dialog or unsent text holds it, and under another account it opens nothing. The text shows names in place of keys, and no longer reaches the notification server as markup (#261).

### Changed
- **Payments check the invoice's amount** before the wallet is asked, for zaps, boosts and podcast streaming; an invoice for another amount, or none, is refused (#187).
- **A zap that did not go out says so**, with the reason and Try again, and says when the payment may still arrive; every failure used to end in "Zapped!" (#187).
- **Wallet payments** wait at most 8 s for the wallet relay, hear a reply that comes back at once, and close the relay connection when they end (#184).
- **plugin-http's root list**: webpki-roots 1.0.10 and rustls-webpki 0.103.16 drop eMudhra's compromised roots and intermediates; Mozilla's other changes since 1.0.6 come with it: 19 more roots out (20 with eMudhra's), 4 in (#186).
- The Support page names the developer's real account (#239).

### Fixed
- **A damaged `vega.db` or `relay.db` is set aside** (`*.corrupt-<time>`) and a fresh one started, as is one holding the other's tables; a SQLite database moves with its `-wal`, `-shm` and `-journal` or not at all, and a rename that fails partway is undone. Notifications read on this computer show as unread once after a rebuild (#215, #217).
- Bunker logins from a one-time link reconnect at startup and on an account switch (a spent secret is left out of the second try), and a signer that is asking its user is waited for, up to 70 seconds. An answer that comes after the user went on to another account no longer takes over; a login approved by then is added to the accounts (#258).
- A newest mention older than seven days was announced every minute. The badge and the desktop notifications ask the page's rule for muted people, muted words and one's own zaps. Back after opening a conversation leads to where it was opened from. "Notifications" is not cut beside its badge in a narrow sidebar (#261).
- The mute and bookmark lists that builds before v0.16.2 kept for the whole computer went to every account added later, which published them under its own key; they go to the first account only and are then removed (#268).
- An account change left the previous account's unread count and new followers on the Notifications badge; they are kept for that account's return (#268).
- Fountain cards only for links whose host is Fountain's (#206).
- An empty text box on Linux showed a sideways scrollbar under its placeholder (#241).

### Maintenance
- Tauri 2.12.7 and its plugins, React 19.3.1, rusqlite 0.43 (SQLite 3.54.1), zip 9.8.2, url 2.5.9, cookie 0.18.3, DOMPurify 3.4.18, marked 18.2.1, Tailwind 4.3.5, vite 8.3.8, vitest 5.1.2, jsdom 31 and the other weekly updates (#194, #195, #197, #205, #209, #214, #216, #224, #226, #234, #242, #246, #247, #252, #253, #254, #255, #256, #260).
- `release.yml` runs with `permissions: {}`, checkouts set `persist-credentials: false`, and `test.yml` gains a `rust-macos` job (#206, #237).
- README, ROADMAP, SECURITY, CONTRIBUTING and AGENTS brought up to date (#228, #248).

## v0.16.4 — The right update command (2026-10-21)

### Fixed
- **The update banner on a pacman install named the AUR's development package.** Vega under `/usr` or `/opt` on a machine with pacman was told "Update with `yay -S vega-nostr-git`", which for the stable AUR package `vega-nostr`, or the package prepared for Omarchy's repository, offers to replace it with a build of main. Vega now reads `VEGA_PACKAGED_BY` (`omarchy`, `aur`, `aur-git`, `flatpak`), set by the package recipe at build time; `install_info` reports it and the banner names that package's command (`sudo pacman -Syu`, with the banner's note that Omarchy's repository gets it in a day or two; `yay -S vega-nostr`; `yay -S vega-nostr-git`; `flatpak update com.veganostr.Vega`). A package it cannot place says "Update with your package manager." with no command; .deb and .rpm installs are unchanged (#183).
- **The Flatpak offered "Update & restart"**: it runs from a read-only `/app`, which the path test took for a portable build. Its manifest now sets `VEGA_PACKAGED_BY=flatpak` (#183).

### Maintenance
- `flatpak/com.veganostr.Vega.desktop`: `StartupWMClass=vega`, the binary's name; Tauri hands GTK no application id, so that is the window's class (#183).
- CLAUDE.md, release step 6: the AUR recipes export `VEGA_PACKAGED_BY` before `npx tauri build`, from this release's bump on (#183).

## v0.16.3 — One relay, one name (2026-10-21)

### Changed
- **`relay2.veganostr.com` is a second name for `relay.veganostr.com` now**, served by the same relay since 21 October; the old name stays. A relay list that holds relay2 gets `relay.veganostr.com` in its place, once, the same relay under its new name; with both names in it, `relay.veganostr.com` is kept once, where whichever of the two came first stood; a list without relay2 is left alone. The change marks the relay list as not shared yet (shown to an account that can sign): a relay list shared before may still name relay2 on the network, and with Relay reach on Vega then connects to it under that name; sharing the list again updates that copy, and the extra connection can last until Vega next starts. Relay recommendations count relay2 as `relay.veganostr.com` and no longer offer it.

### Maintenance
- `startLiveFeed` stops the previous subscription through `stopSubscription` (#181). No behaviour change: the live feed starts only after the connection monitor's reset, which disconnects the old pool first, and the auth policy already sweeps such orphans before signing in.
- Four new release scripts in `scripts/` (`bump-version.sh`, `verify-release.sh`, `build-latest-notes.py`, `latest-json-notes.sh`); the release procedure in CLAUDE.md rewritten and the file audited against the code (#180).

## v0.16.2 — The Vega relay is strfry (2026-10-20)

### Changed
- **Vega's public relay is now `wss://relay.veganostr.com`**, a strfry relay, in place of the Go relay at `relay2.veganostr.com`, which is being retired. A fresh install gets the new one. A relay list that holds relay2 gets the new relay added in front of it and keeps relay2 for now: until relay2 becomes an alias of the new relay on the server, it is the only relay holding some of what Vega users published, such as encrypted messages and zap receipts since September. A later version takes relay2 out once the two names point at one relay. A list you took the Vega relay out of is left alone.

## v0.16.1 — A first day that makes sense (2026-10-20)

### Added
- **Creating an account asks what people should call you.** The name goes out as the account's first profile; if no relay takes it, the flow says so. The welcome screen says what Vega is before it asks for anything.
- **A "start here" card above the feed** for an account made in Vega: add a picture, write a bio, follow a few people (three ticks it), back up your secret key if you chose to do it later, say hello, and the topics you picked. Dismiss it or finish it; either is for good.
- **People to start with**: the authors of today's trending notes who have a name and a picture, those posting on your topics first. It sits above the Following feed while you follow fewer than three and stays for the rest of the session, is in People until you follow three, and under Discover people until you follow someone. People has a Find tab, and is back in the sidebar.
- **Looking around offers a way in**: "Create account" and "I have a key" open the sign-up flow over the app. The sign-in dialog lost its "New account" tab and links to the flow. The amber "Read-only mode" banner is gone; a public-key account is told whose view it is, and someone signed out is offered Sign in.
- **A reminder until the key is backed up.** The backup step's one action is Copy secret key, and its box cannot be ticked until the key has been copied or seen. "Later" is remembered per account and a banner asks until the key has been copied once.
- **The empty views a new account meets first say what they are for and offer the next step**: Following, People, Notifications, Zaps, Value 4 Value, and your own profile with no name or bio yet ("Set up your profile") or no notes ("Write your first note").

### Changed
- **An account with no name is called one thing everywhere**: the two ends of its public address, `npub1z4t…t3pm`. There were four shortenings, three of them cut from the hex key. A placeholder avatar shows the first whole character of the name, and the outline of a person for an account with no name. Mentions in bios and messages show the person's name, as notes do.
- **From this version on, "What's new" on the update banner shows the notes of every release since the version you have**, newest first. It used to show a fixed text whose newest section was v0.14.0. For this update the notes were put into the updater's file by hand, so the old panel shows them too.
- "Login" is "Sign in" everywhere, and the "Private key" tab is "Secret key". The topics picked at sign-up are kept per account. The profile editor's placeholders say what goes in each field. Trending hashtags are kept to what someone would write after a hash.

### Fixed
- **Names fetched while the network was off stayed keys until a restart.** A profile fetch that found nothing was cached for the session; it is now a miss, and the next card for that account asks again after half a minute, then two, then every ten.
- **A new account could not follow anyone.** Its Following tab said the relays could not be reached: "follows nobody" was confirmed only when every relay had answered, and one quiet relay was enough to leave it unknown, with fifteen of eighteen answering. A key made in the sign-up flow follows nobody, and Vega knows it without asking.
- **Your own profile**: a name no relay took was shown anyway; a fetch that found nothing blanked the profile and took the name out of the saved account; the previous account's profile stayed on screen after a change of account; an older copy held by a slow relay could replace the one just saved; and a save made after switching accounts could go out under the other account's key. The own profile is now read from each relay on its own, as the follow list is, and a save signs only for the account it was opened for.
- With the compose box focused and empty, the first click on what was under it did nothing.
- Removing an account also ends its start-here card and its backup reminder.

### Maintenance
- README and ROADMAP brought up to date; the install command's `.deb` and `.rpm` names matched none of the release files.

## v0.16.0 — A reworked interface, and every relay event checked (2026-10-19)

### Security
- **Every event a relay sends is checked: its signature, and that its id is the hash of its own contents.** NDK 3.0.3 did not do either reliably on its own: for relays added after start-up it stopped checking signatures altogether, and its record of already-checked signatures could be fooled by a chosen event id. Either way a relay could hand Vega a note or a profile in someone else's name, or a follow list in yours, and the next Follow click would have republished that list under your key. Private messages were not affected. Reported to NDK's author on 2026-10-12; a fix is offered upstream in nostr-dev-kit/ndk#403. No misuse is known.
- rustls 0.23.46 for RUSTSEC-2026-0346 to 0349, and Tauri's fs plugin 2.7.1 with two fixes to its scope checks. The zip advisories RUSTSEC-2026-0367 to 0369 are accepted with the reason written down: zip is used only by the updater on Windows, on an archive whose signature has already been verified.

### Fixed
- **The mute list and the bookmark list can no longer be overwritten by accident.** They were published whole, as this computer held them, over whatever the relays had, with the private part other clients keep there written empty; a first mute on a new computer could replace a list of a hundred. Each change is now made on the relays' copy as it stands, and nothing is published while that copy is unknown. Nothing muted or saved under older versions is lost, and each account has its own lists.
- **"Posted." means a relay on the network has it**, not only the built-in relay. The same went for a follow, a profile edit or a relay list made offline.
- **A list says it is empty only when a relay said so.** When nobody answered it says so and offers Try again, and a failed refresh keeps its rows.
- Adding a read-only account while signed in with a key left that key in use, so the podcast, mute and bookmark lists could be published under the previous account's key. A change of account now lets go of it.
- A message is sent once the recipient's copy is out; when only your own copy failed, a second press used to send it twice.
- Looking someone up by name@domain (search's `by:`) had found nobody since at least March. It works now.
- Value 4 Value counts a payment whose confirmation came late as sent, and names one that failed.
- The relay badge says when relays are not answering. "Connection lost" goes when "Back online" comes.
- A removed relay no longer comes back. Removing an account also removes its wallet connection.
- A failed podcast subscription change is no longer lost at the next start. Leaving a thread through the sidebar no longer takes the whole app down.

### Changed
- **The October 2026 interface review.** One content column for lists and feeds; seven text sizes in place of 660 hard-coded ones, note text at 15px; every theme's text colours at 4.5:1 or better; rounded corners; Sepia retired (it becomes Gruvbox); buttons in three levels, one switch, one view header.
- **The note action row**: icons in 32px targets in a fixed order, a near miss never opens the thread, Repost and Quote share one menu.
- **Articles**: a bundled reading face (Literata), a size and measure that follow the window, the writer at the end, marked read near the end of the text, rebuilt cards.
- **The editor** is the reader's page; Publish opens a sheet with the card as it will appear; published articles can be edited in place.
- **The sidebar** has eight places, a Write button and four tools at the foot. **Settings** is in six groups. **Relays** shows your relays apart from extra reach, with Undo on Remove.
- **Notifications** has tabs for mentions, zaps and followers. **New message** finds people you follow by name.
- **A wallet counts as connected once it has answered.** Text size scales the whole window. Back keeps your place in list views.
- Toasts confirm what nothing else shows and say when something failed. Escape closes what opened last, and dialogs take and return focus.

### Maintenance
- Tauri 2.12.3 and its plugins, marked 18.1, lucide-react 1.55, @tanstack/react-virtual 3.14.19, tokio 1.53.3, serde_json, sha2; quinn-proto 0.11.18 (in the lockfile, not compiled).
- The leak check anchors private IP ranges to the start of an address.

## v0.15.10 — Your follow list and your key are safer (2026-10-11)

### Fixed
- **Following or unfollowing someone can no longer replace your follow list with a near-empty one.** When the relay holding your list answered more slowly than your other relays, Vega could read the list as empty, show "You're not following anyone yet", and then publish a list containing only the person you had just followed. Vega now asks each relay on its own, never publishes a list it did not load, keeps everything else the list contained, and remembers the list on this computer so a slow or unreachable relay cannot shrink it. When the list really cannot be loaded, the Following tab and the People view say so and offer **Try again**.
- **Removing an account asks first.** "Remove" in the account menu deleted the account's secret key from this computer on a single click. It now explains what will be deleted, offers to copy the key first, and needs a second click. "Sign out" is unchanged and keeps the account.
- **Article text can be selected and copied**, in the reader and in the editor's preview.
- **Escape behaves predictably.** It closes the keyboard help without also changing the view, no longer jumps away from Settings or other sidebar screens, and now closes the zap dialog, the reaction picker, the note menu and the emoji picker.
- A thread shows "Loading replies…" while replies load, instead of "No replies yet."
- Publishing an article now confirms that it went out. A failed publish says your draft is safe.

### Changed
- **The key backup step tells you where the key is kept.** It used to say Vega never stores your secret key, while keeping it in your system keychain so you stay signed in. The login screen during setup now hides a pasted secret key, and login errors say what was expected.
- **Vega warns you if it could not save your key to the system keychain**, which would otherwise sign you out on the next start with no explanation.
- Mutiny is no longer offered in the wallet list; the service has shut down.

### Security
- Requests Vega makes through its built-in HTTP client now have every redirect checked against the allowed destinations, not only the first address. A server can no longer redirect such a request to a local or internal address.

## v0.15.9 — A usable Articles tab and Tauri 2.12 (2026-10-11)

### Changed
- **Articles → Latest is filtered now.** It used to show the newest long-form events from the relays with no filtering at all; on a sample of the 80 newest, 30 were spam galleries from keys with no profile and 42 were an RSS bridge reposting news sites. Latest now applies the same mute list, keyword mutes and language filter as the feed, requires the author to have a profile, and hides RSS reposts by default — with a switch under **Settings → Articles** to show them. Following is unchanged apart from the shared filters, so an RSS feed you chose to follow still shows there. Author profiles for the tab are fetched in one batch instead of one request per card.
- **Tauri 2.12** runtime and plugins (dialog 2.8, fs 2.6, http 2.8, notification 2.5, opener 2.7, process 2.4, updater 2.13.2). The Rust and JavaScript halves moved together, which is what the version check added in v0.15.8 enforces.
- Dependency updates: lucide-react 1.52, @tanstack/react-virtual, dompurify, and the dev toolchain (vite 8.3.3, vitest 5.0.3, jsdom 30.1.2).

### Security
- source-map-js updated to 1.2.2 for [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q), an event-loop denial of service through crafted source-map section offsets. It is a build-time dependency of the CSS pipeline, not shipped in the app.

### Maintenance
- Dependabot now waits before proposing a version: 3 days for patches, 7 for minors, 14 for majors (7 for Actions). Security updates still arrive immediately.
- The stub `@types/marked` package is gone; marked ships its own types.
- Docs: the release verification rule for `latest.json` URLs now describes how the updater actually downloads (v1 of tauri-action serves binaries only to a request that asks for them).

## v0.15.8 — TLS security update and a stable Arch package (2026-09-27)

### Security
- **rustls moved off [RUSTSEC-2026-0285](https://rustsec.org/advisories/RUSTSEC-2026-0285)**, where TLS 1.3 handshake messages were accepted across encryption-level boundaries. rustls is the TLS library under Vega's network requests and its auto-updater's downloads. Updated to 0.23.45.

### Changed
- **Arch Linux: install `vega-nostr`.** Until now the only AUR package was `vega-nostr-git`, which builds the development branch and so ships unreleased work. The new `vega-nostr` builds the latest release tag and is what the README now recommends; `vega-nostr-git` stays for anyone who wants the development branch. Both now build the way the official releases do: from the exact reviewed lockfiles, without running package install scripts.
- Dependency updates: React 19.3, the Tauri updater and HTTP plugins, dompurify, marked, lucide-react, and the dev toolchain (vitest 5).
- **Build integrity.** This is the first release built with Rust's `--locked` in the release pipeline, and CI now fails when Tauri's Rust and JavaScript packages drift out of step — a mismatch that would otherwise only surface as a failed release.
- Development now needs Node.js 22.22+ or 24.15+ (the test tooling requires it); building alone still works on Node 20.19+.

## v0.15.7 — Messages survive a network change (2026-09-01)

### Fixed
- **Messages no longer goes quiet after the network changes underneath the app (#65).** A laptop waking from sleep, a KVM switch, or wifi taking over from ethernet can take the network away without the connection ever being properly closed — so Vega kept seeing a connection that looked perfectly healthy while nothing could pass through it, and none of its reconnection logic ever triggered. Only restarting the app brought Messages back. Vega now judges whether relays are reachable by whether they actually answer, and recovers on its own within about half a minute. Messages also tells you when it can't reach a relay, with a **Try again** button, instead of showing an empty inbox that looks like you have no conversations. Thanks to **@DalShooth** for the report.
- **Text in direct messages and notes is selectable again (#64).**

### Security
- **h2 moved off [RUSTSEC-2026-0258](https://rustsec.org/advisories/RUSTSEC-2026-0258)**, an unbounded-queue flaw in the HTTP/2 library behind Vega's network requests and auto-updater that a hostile server could use to exhaust memory. Two yanked crates (`chacha20`, `fastrand`) were replaced in the same pass.

### Changed
- Dependency updates: dompurify, zustand, lucide-react, vite, and the dev toolchain.
- **Build integrity.** Rust builds now install exactly the reviewed lockfile and fail loudly on any mismatch — the guarantee the JavaScript side already had through `npm ci`. Every commit on the release branch now gets its own test run rather than being cancelled by the next merge, and a weekly dependency audit reports new advisories.

## v0.15.6 — DMs reach your DM relays (2026-08-23)

### Added
- **NIP-17 DM relay lists (kind 10050) are honoured (#49).** Fetching your messages now also asks your own published DM relays, and sending a DM publishes each gift wrap to its owner's DM relays (the recipient's for their copy, yours for the self-copy) — always merged with your configured relays. Gated on **Relay reach**; with it off, Vega stays on your configured relays as before. Your own published DM relays count as "my relays" for the relay-authentication scope, since a dedicated DM inbox relay is exactly the relay that requires NIP-42 before serving messages.

### Fixed
- **Messages open faster on remote signers (#61).** Gift wraps are decrypted in bounded batches instead of one at a time, and a message decrypted once is not decrypted again in the same session (in memory only — decrypted content is never written to disk).
- **Feeds no longer end early on one empty relay answer (#63)**, and switching feed tabs starts at the top (#62).

## v0.15.5 — NIP-42 relay authentication (2026-08-22)

### Added
- **Relay authentication (NIP-42).** Some relays won't serve your gift-wrapped DMs until the client proves who you are; Vega previously had no NIP-42 support, so on those relays Messages sat empty with no explanation. Vega now answers authentication challenges — governed by a new **Relay authentication** setting (Relays view and Settings), because signing an AUTH event tells the relay who you are: **My relays only** (default) or **Any relay that asks**. When Vega declines a challenge, it now says so instead of leaving an empty screen.

## v0.15.4 — Bunker restore & diagnostics log (2026-08-20)

### Fixed
- **Remote signer (bunker) sessions no longer go read-only after a restart (#47).** The v0.14.3 connect fix applied only to fresh logins; a restored session re-sends the same connect secret and hit the same failure, and a failed reconnect also rewrote the account's login type, making it permanent. Reconnect now works, keeps the login type on failure, times out instead of hanging, and reports failures.
- **The unbounded diagnostics log is gone.** Since v0.13.0 Vega appended to `~/vega-diag.log` with no cap. Disk logging is now opt-in (Settings → Diagnostics), capped at 5 MB with rotation, and the old file is cleaned up once (only when it carries Vega's own marker).

### Changed
- Dependency updates (rusqlite 0.40, marked 18, sha2 0.11); SECURITY.md, CONTRIBUTING.md and CODE_OF_CONDUCT.md added.

## v0.15.3 — Browse without signing in (2026-08-15)

### Added
- **Look around first.** The welcome screen no longer requires a key — browse Trending read-only and sign in when you want to post (#34).

### Changed
- **The relay badge counts *your* relays**, with a separate `+N` for anything beyond them (built-in relay, NIP-65 reach). No `+N` with Relay reach off means Vega is staying inside your list (#36).
- **Relay reach now governs every path that adds relays**, including the NDK behaviour that connected to your *published* relay list on login. Follow-feed refreshes also open fewer connections (one relay per followed author instead of two).

## v0.15.2 — Relay list fixes & Relay reach (2026-08-14)

### Fixed
- **Relay list changes apply immediately (#35).** Removed relays used to return on the next refresh until restart; added relays weren't subscribed to until restart.

### Added
- **Relay reach switch** (Relays view + Settings). Vega's NIP-65 outbox model — connecting to the relays the people you follow publish to — stays on by default, but can now be turned off to confine Vega to your configured relays.

## v0.15.1 — DM notifications done right (2026-08-10)

### Added
- **Desktop notifications for incoming DMs** (NIP-04 and NIP-17), on by default, toggleable in Settings → Notifications. The notification names the sender and nothing else — no message content ever reaches the OS notification system. Nothing is announced retroactively and no decrypted content is stored.
- **Growing composers.** The message and quote composers grow as you type instead of being fixed two- and three-line boxes; tidier Messages sidebar with a "New message" link.

### Note
- Supersedes v0.15.0 (published an hour earlier), which included a preview of the message text in the notification — the wrong default for an encrypted-messaging client. v0.15.0 remains published only so its update entry keeps working.

## v0.14.3 — Bunker login & proxy DNS (2026-08-10)

### Fixed
- **Remote signer (NIP-46) login works with spec-compliant bunkers (#17).** NIP-46 allows a signer to answer `connect` with the URI's secret instead of `ack`; Vega accepted only `ack`, so those logins failed as "undefined". Also reported upstream (nostr-dev-kit/ndk#399). Reported and verified by @DalShooth against a real Bunker46.
- **Proxy DNS leaks on Vega's own requests (#11).** Update checks, uploads and lookups now resolve hostnames through the SOCKS5 proxy; relay WebSockets (in the webview) may still resolve locally — noted in Settings.

### Changed
- **Supply-chain hardening:** release builds install from the exact reviewed lockfile with scripts disabled, all GitHub Actions pinned to commit SHAs, dependency monitoring extended to Rust and the build pipeline; the embedded relay's signature verification is now pinned by tests.

## v0.14.2 — Reliable key storage on Linux (2026-07-18)

### Changed
- **Linux key storage now uses the system secret service** (gnome-keyring / KWallet) instead of the kernel keyring. Your secret key now survives reboots reliably, and — importantly — persists inside sandboxed installs (Flatpak), which the kernel keyring could not. macOS and Windows are unchanged.

### Migration
- **Linux users re-enter their key once** after this update. The previous kernel-keyring entry isn't readable by the new backend, so on first launch you'll sign in again; after that it persists as normal.
- Requires a running secret-service provider (gnome-keyring or KWallet — standard on GNOME/KDE and most desktops).

## v0.14.1 — Fix Support view crash, add proxy/Tor support (2026-07-15)

### Fixed
- **Support view no longer crashes.** Opening Support (the About/donate view) crashed the app with a blank "Vega crashed" screen (React error #130). `react-qr-code` ships CommonJS, and since the Vite 8 / Rolldown migration (v0.13.2) its default import resolved to the module namespace object instead of the component, making the QR code an invalid element. The import now unwraps to the real component. Reproduced and verified fixed against the production build.

### Added
- **Configurable network proxy (HTTP / SOCKS5), including Tor.** New section in Settings routes Vega's traffic — relay WebSockets, Rust-side fetches, and update checks — through a proxy. Contributed by [Anderseta](https://github.com/Anderseta) ([#10](https://github.com/hoornet/vega/pull/10)).
- **Contributors section** in the README.

### Known limitation
- The proxy routes traffic but DNS may still resolve locally, so relay hostnames can leak. Full DNS privacy (e.g. `socks5h` for Tor) is not guaranteed yet — noted in the proxy settings and tracked in [#11](https://github.com/hoornet/vega/issues/11).

## v0.14.0 — App identifier moves to `com.veganostr.Vega` (2026-07-14)

### Changed
- **App identifier is now `com.veganostr.Vega`** (was `com.hoornet.vega`). Reverse-DNS app IDs must sit on a domain the project controls; Flathub rejects anything else, and this keeps Vega's identity consistent across Flathub, winget and the native installers.

### Migration
- **Existing data is carried across automatically on first launch.** The identifier keys every per-app directory, so v0.14.0 moves the old directories to the new ones before opening anything: the SQLite cache (`vega.db`), the embedded relay's database (`relay.db`), and webview localStorage (themes, drafts, podcast subscriptions, article read-state). All three per-platform roots are covered — WebView2 keeps localStorage under `%LOCALAPPDATA%` on Windows, and WKWebView keeps it under `~/Library/WebKit` on macOS, neither of which is the app data dir.
- The migration only ever moves into a fresh install; an existing directory with data in it is never overwritten.
- **Keys are unaffected.** The OS keychain service name is independent of the app identifier, so you stay logged in.
- **Windows only:** the identifier change makes Windows treat v0.14.0 as a new application, so it installs alongside v0.13.2 rather than replacing it. Data is carried over; remove the old "Vega" entry from Add/Remove Programs. One-time only.

## v0.13.2 — Mute-aware search, collapsing compose box & resizable sidebar (2026-06-15)

### Added
- **Update banner changelog.** When an update is available, a "What's new" toggle expands the newest version's release notes inline (rendered as markdown), with a link to the full changelog on GitHub. The notes were already fetched by the updater but never shown.
- **Resizable left sidebar.** Drag the right edge to set the sidebar width (clamped 160–360px); double-click to reset. The chosen width persists to localStorage. Collapse-to-icons is unchanged.

### Changed
- **Search now respects the mute list (#7).** Notes, articles, and people from muted pubkeys — and posts matching muted keywords — are filtered out of search results, matching the feed. Previously only the people *suggestions* list was filtered.
- **Compose box collapses when idle (#6).** The note composer shows as a single line until focused, then expands to full height with its toolbar; it stays expanded while you interact with its controls or have unsent content. Reclaims vertical space at the top of the feed (reported as oversized on macOS).
- **Build migrated to Vite 8 / Rolldown.** `manualChunks` converted to the function form Rolldown requires. This also drops the `esbuild` dev-server dependency, clearing two Dependabot alerts (one high, one low).

## v0.12.9 — Web of Trust everywhere (2026-04-23)

### Changed
- **Web of Trust filter now applies everywhere.** Previously it only hid notes from outside your social graph on the global feed. It now also filters:
  - **All feed tabs** — global, following, and trending.
  - **Reaction pills** — emoji counts no longer include reactions from pubkeys outside your trust graph.
  - **Zap totals** — sat counts and zap counts no longer include zaps from outside your trust graph. Zaps are filtered by the actual zapper's pubkey (from the inner zap request), not the outer LNURL service pubkey.

### Removed
- The "new account" badge on notes. It marked pubkeys whose kind-0 profile event was newer than 60 days, on the assumption that that approximated account age. It doesn't — kind-0 `created_at` is "profile last updated," so anyone who tweaked their bio recently got flagged regardless of how long they've been on Nostr. Dropped until there's a real signal to use.

## v0.12.8 — Fix Linux OOM crash (2026-04-16)

### Fixed
- Linux WebKit web process no longer grows unbounded to 8–12 GB and self-kills. Memory now oscillates at ~0.85–1.6 GB during heavy scrolling on Linux and Windows. Root cause: the Blossom SHA-256 URL auto-detection regex introduced in v0.12.6 caused 3–5× more `<img>` elements per feed page, which combined with WebKitGTK's weak bitmap eviction pushed the WebProcess past its self-kill threshold. Blossom URL auto-detection is temporarily disabled pending proper validation in a future release.
- WebKit rendering: `WEBKIT_FORCE_SOFTWARE_RENDERING=1` on Linux to keep the Wayland compositor path intact on Hyprland.
- `fetchNotifications` was firing 3× in the first 8 seconds of login; now fires once and the first background poll is delayed to 90s.

### Changed
- v0.12.7 OOM firefighting reverted: follow feed back to 100 events, global feed caches up to 200 — matching pre-crisis v0.12.6 behavior.

## v0.12.7 — Upload Fixes (2026-04-13)

### Fixed
- Image uploads now work again — nostr.build and files.sovbit.host endpoints updated to their current NIP-96 URLs; removed void.cat (dead) and nostrcheck.me (returned broken URLs without file extensions)
- NIP-98 HTTP Auth header now includes the required SHA-256 payload hash, fixing rejections from strict NIP-96 servers
- SVG files are now rejected with a clear error message before upload in profile picture, banner, compose box, and inline reply — SVGs were silently uploading but rendering as broken images on all Nostr clients

## v0.12.6 — Rich Text Everywhere (2026-04-10)

### Added
- Profile bios now render clickable links, `@mentions`, and `#hashtags` — profiles link to other profiles automatically
- DM messages now render clickable URLs, inline images, nostr entity links, and hashtags
- Article editor: selecting multiple images now inserts all of them correctly (previously only the last one was kept)
- Article editor: image thumbnail strip is now clickable — opens a full-size lightbox

### Fixed
- Blossom / NIP-96 image URLs with non-standard extensions (`.jp`, no extension) now render as inline images
- `nostr:` entity matching made case-insensitive for broader compatibility
- Multi-image article upload now inserts images with proper spacing between them

## v0.12.5 — UI Polish & Consistency (2026-04-09)

### Fixed
- V4V auto-streaming now stays off when manually disabled mid-episode; previously any play/pause/seek event would re-engage it for the same episode

### Changed
- Sentence case applied consistently to all button labels, tab labels, status text, and placeholders across every view
- All hard-coded colors (`amber-*`, `gray-*`, `bg-white`, `text-white` on non-colored backgrounds) replaced with theme tokens — correct appearance across all 7 themes
- All debug logging routed through `debug.ts` — production builds are fully silent (zero `console.*` leaks)
- Unicode punctuation: `...` → `…`, ASCII `x` close buttons → `×` throughout
- Hover `title` tooltips added to all truncated text (names, NIP-05, relay URLs, npub/nsec)
- Focus rings added to interactive elements for keyboard navigation
- `aria-label` added to all icon-only buttons

## v0.12.4 — Polls, Custom Relay & UI Polish (2026-04-06)

- NIP-1068 Polls — create, vote, animated result bars
- Switched default relay to Vega's custom Go relay (`wss://relay2.veganostr.com`)
- Note action icons with tooltips
- Fix duplicate search results (people search deduplication)
- Fix thread indentation overflow on narrow windows

## v0.12.3 — Fix Direct Messages (2026-03-xx)

- Fix DMs not loading — switched from fetchEvents to subscribe-based fetch for NIP-17 gift wraps

## v0.12.2 — Vega Public Relay

- `wss://relay2.veganostr.com` included by default

## v0.12.1 — Fixes

- Fix empty Media feed (24h time window)
- Fix empty Trending feed (retry on empty)
- Read-only mode banner

## v0.12.0 — Podcasts & Value 4 Value

- Built-in podcast player with Fountain.fm + Podcast Index
- V4V streaming sats per minute to creators
- Auto-streaming with per-episode caps and weekly budgets
- V4V sidebar dashboard with history

## v0.11.0 — Embedded Relay & Polish

- Embedded Nostr relay (strfry), naddr links, new themes, follower badges

## v0.10.0 — Rename to Vega

- Project renamed from Wrystr to Vega (named after Jurij Vega)
- All localStorage/keychain keys preserved for backward compatibility
