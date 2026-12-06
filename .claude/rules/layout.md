---
paths:
  - "src/index.css"
  - "src/components/shared/BodyPortal.tsx"
  - "src/components/feed/**"
  - "src/lib/mediaFit.ts"
---
## Layout rules (from the October 2026 UI review)

- **Lists and feeds share one content width: `.content-column` (42rem / 672px), in `src/index.css`.** The class goes on the *scroll container*, where it centres the content with padding, so the scrollbar stays at the edge of the pane. Use `.content-column-block` for a block outside a scroll container (the compose box). Before this every list ran the full width of the window: 140-character lines and, at 1920 wide, a single photo 1,636px across and taller than the window. A new list view gets the class; do not set a width per view.
- **Anything `position: fixed` that can be opened from a feed row must render through `BodyPortal`** (`src/components/shared/BodyPortal.tsx`). `Dialog` does, so a dialog needs nothing more. Feed rows are positioned with a CSS transform (the virtual list), and a transformed element is the containing block for fixed descendants: a dialog mounted in a row dimmed one note, was centred on it, and scrolled away with the feed. The portal wrapper carries the text-size zoom, which lives on the window's root box.
- **React events bubble out of a portal to its React ancestors.** A component that treats a click anywhere inside it as navigation (`NoteCard`) must check `e.currentTarget.contains(e.target)` first, or clicking a label inside a dialog opens the thread behind it.
- **The avatar row in a note is `items-start`.** Without it the avatar button stretches to the card's height and centres the picture: on a tall post the face sat hundreds of pixels below the name, and the whole strip opened the profile.
- **A lone feed image keeps its fixed 4:3 frame** (the virtual list needs the height before the picture loads) and is fitted by `soloImageFit` in `src/lib/mediaFit.ts`: fill the frame when the picture is about that shape, show it whole otherwise. The frame is capped at 70% of the window height (`--window-h`, not `vh`: see the type-scale section).
- **The feed opens on the tab the user picked last** (`wrystr_feed_tab`), otherwise Following when signed in and Trending when not. Tabs the app picks as a default are passed `{ remember: false }` to `setFeedTab`, so only the user's own choice persists. An account that follows nobody is sent to Trending once, and only after the follow list actually loaded.
