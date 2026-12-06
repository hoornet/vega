---
paths:
  - "src/lib/mentions.ts"
  - "src/hooks/useMentions.ts"
  - "src/components/shared/MentionList.tsx"
  - "src/components/feed/ComposeBox*.tsx"
---
## Mentions

`@` and a few letters in a box that writes (the compose box, the reply boxes, the article's comment box) suggest people to mention; picking one writes `nostr:npub1…` into the text. Until November 2026 there were no suggestions, and a user reported having to switch clients to mention someone.

- **The mention is `nostr:npub1…` in the text, nothing else.** NDK turns it into the note's `p` tag at publish (`generateContentTags`), and every client draws it as the person's name, Vega's `MentionName` included. No per-box map from a shown name to a key, which a draft restored from storage would lose. Under the box, "Mentions: Alice, Bob" says who the text mentions (`MentionedPeople`), since the key itself says nothing to the person writing.
- **What counts as a mention being typed is `mentionAt`** (`src/lib/mentions.ts`, pure): an `@` at the start or after a space or an opening bracket or quote, so `name@example.com` is not one; only at the end of a word; not a pasted `npub1…`. **With the assistant on, `@vega` at the start of the box is the assistant's, and so is every beginning of it** (`@`, `@v`, `@ve`, `@veg`): those suggest nobody. Past that (`@vex`), or anywhere later in the text, it is a mention.
- **Who is suggested** (`rankPeople`): the people followed first, the newest followed first, a name or a word of it that starts with the query before one that only contains it; then, when the follows give fewer than six and two characters are typed, people from the search relays (`searchUsers`, after a 350 ms pause, numbered so a slow answer for an older query is dropped); never yourself. The follows' profiles are loaded once a session, the first time a mention is started (cache first, then the relays, primed into the shared cache up to 400, as the New message dialog does).
- **The highlight is a person, not a row** (rows reorder as names and search results arrive), from the moment the list appears: before any arrow key it is the person at the top then, so a late name cannot move Enter onto someone else; a new query starts again at the top. Muted people are never suggested, search results are primed into the cache with their date (an older copy must not replace a newer profile), a pick goes through `applyEdit` so Ctrl+Z takes it back, and follows whose names no relay returned are asked for again after 30 s.
- **The box keeps the keyboard** (`useMentions`): the box passes its keys to `onKeyDown` first, which takes the arrows, Enter and Tab (pick) and Escape (close, until the caret leaves that `@word`) while the list shows, and nothing with Ctrl, so Ctrl+Enter still posts. The textarea carries `aria-autocomplete`, `aria-expanded`, `aria-controls` and `aria-activedescendant`; an option takes no focus on press, so the caret goes back after the mention.
- The list is drawn in the flow under the box, not floating: rows of a feed are transformed and clipped, and a list that pushes the box's buttons down needs no layering.
- Tests: `mentions.test.ts` (the rules) and `ComposeBox.mentions.test.tsx` (the flow through the real compose box, the search and `@vega` included).
