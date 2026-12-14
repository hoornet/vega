---
paths:
  - "src/components/shared/Settings*.tsx"
  - "src/components/shared/StartAtLoginSection.tsx"
  - "src/components/shared/AssistantSection.tsx"
---
## Settings

Regrouped after the October 2026 UI review. It was one flat page of sixteen sections in build order, about three screens long with no way to jump: the wallet wizard took a third of the first screen, the secret key was section twelve between "Export Data" and "Muted keywords", and "Network Proxy", "Experimental" and "Diagnostics" sat above it. "Relay reach" and "Relay authentication" were duplicated from Relays under different, more technical labels, and "Muted accounts" was hidden entirely when empty, so nobody learned where muted people go.

- **Seven groups, in this order** (`GROUPS` in `SettingsView.tsx`): Appearance, Account, Wallet for zaps, Notifications, What you see, Assistant, Advanced. Daily preferences first, one-off setup after, and what almost nobody needs last and closed. Each group is a `section` with id `settings-<group>` and a `text-body font-semibold` title; its sections keep the small uppercase labels, as `h3`. A row of jumps under the header scrolls to a group (and opens Advanced).
- **Notifications holds "Start Vega when I log in"**, since notifications arrive only while Vega runs (see "One Vega at a time").
- **Advanced is closed until asked.** Closed it is one line: "Proxy, local relay, diagnostics. Most people never need these." Open, it holds the proxy, the personal relay, diagnostics, and one row that says where the relay privacy settings are ("Open Relays").
- **The relay privacy settings are not in Settings.** Relay reach and relay authentication live in Relays, which has the list they are about and the better wording; a second copy here drifted into technical labels ("Use authors' relays (NIP-65)").
- **The wallet is one row until asked**: "No wallet connected" and "Connect a wallet", which shows the wizard; connected, the wizard's own connected state. The sentence above it says what a zap is, and that Vega never holds money. A link leads to the podcast streaming limits (Value 4 Value).
- **Media uploads is in Account**, between the keys and the backup: the list of servers belongs to the account. See "Media uploads and Blossom servers".
- **Nothing is hidden when empty.** "Muted accounts (0)" says "People you mute appear here", and how to mute. Removing this account from this computer is offered here too, through the same confirmation as the account menu (`RemoveAccountConfirm`), so a key is never deleted without the dialog that offers to copy it first.
- **Labels say what the control does, in plain words**, not the protocol's name: "Text size" (its hint: "Changes the size of everything in the window. Articles follow it on their own measure."), "Back up follows and bookmarks" (and that the file does not include the secret key; it used to say "Your keys, your data" of an export that held no key), "Hide strangers" with the switch "Only show people connected to me", "Hide automatic news reposts", "Run a relay on this computer". The proxy's safety sentence is in the warning colour and in the user's words: "Not fully private yet. Your network provider may still see which relays you look up, even with the proxy on."
- **The theme picker is a grid with room for the whole name**; in a wrapping row of fixed-width buttons "Catppuccin Mocha" was cut to "Catppucci…".
- `SettingsView.groups.test.tsx` holds the order, Advanced closed with its one line, the absence of the relay switches, the wallet row, the muted accounts at zero, the plain labels, the removal confirmation and the version line. `SettingsIdentity.test.tsx` holds the secret key row.
