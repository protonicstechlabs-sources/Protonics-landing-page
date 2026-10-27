# Protonics public site: design system ("Before and after", direction C)

Chosen by Sai on 28 Oct 2026 (DECISIONS D123), from `docs/UI-DIRECTIONS-2026-10-28.md`. It replaces "The well-kept board" (D2) on the **public site only**. `/admin` keeps `src/styles/global.css` unchanged; the public pages use `src/styles/site.css`. Tokens live once, at the top of `site.css`; nothing else hard-codes a colour.

**Idea.** A shop owner's evening of unanswered messages becomes a counter you can tidy with one switch: the routine ones answered, the ones that need you set aside. Warm, human, editorial; about getting time back, not about technology.

## Colour

One ground, one ink, one accent. The accent marks the action (primary button, links in running text, "for you" items) and nothing else. Running text is full ink; muted is for secondary notes only.

| Token | Light | Dark | Use | Contrast |
|---|---|---|---|---|
| `--paper` | `#FBF9F6` | `#15110E` | Page | |
| `--surface` | `#F0EBE4` | `#241D18` | Cards, form panels, the 3D stage | |
| `--surface-2` | `#E7E0D6` | `#30271F` | Hover on surfaces, step bars | |
| `--ink` | `#1B1714` | `#F4EEE8` | Text, outline buttons, active toggles | 16.9 / 16.3 on paper |
| `--muted` | `#5C534B` | `#B8ADA2` | Notes, captions | 7.2 / 8.5 on paper; ≥ 5.7 on surface-2 |
| `--accent` | `#B3261E` | `#FF7B6B` | Primary button, inline links, "for you" | 6.2 / 7.4 on paper; 5.0 on surface-2 |
| `--on-accent` | `#FFFFFF` | `#15110E` | Text on the accent | 6.5 / 7.4 |
| `--accent-press` | `#8F1D17` | `#FF968A` | Primary button hover/pressed | 8.9 / 8.9 with on-accent |
| `--field-line` | `#857A70` | `#8C8177` | Input borders (WCAG 1.4.11) | ≥ 3.2 / ≥ 4.4 on every surface |
| `--danger` | `#A4161A` | `#FF8F85` | Error text and borders | 6.5+ / 7.5+ |
| `--wa`, `--wa-ink` | `#25D366`, `#0B3D22` | same | WhatsApp only (its brand colour) | 6.2 |

**The two themes must look clearly different:** light is warm white paper with near-black ink; dark is warm near-black with cream ink. No section inverts inside a theme (no dark slabs in light, no light slabs in dark).

## Type

| Role | Face | Size | Notes |
|---|---|---|---|
| Display (h1, statements) | **Fraunces** 600, optical size 144 (self-hosted, OFL, 17 KB) | `clamp(2.75rem, 1.4rem + 5.4vw, 6rem)`; phone 48 px | Upright only, never italic. Tracking −0.03em, leading 0.98. Two lines max. |
| Heading (h2) | Fraunces 600 | `clamp(2rem, 1.2rem + 2.6vw, 3.5rem)` | Leading 1.02 |
| Title (h3) | Instrument Sans 650 | `clamp(1.25rem, 1.1rem + .5vw, 1.5rem)` | Tracking −0.01em |
| Body | **Instrument Sans** 400 (self-hosted variable, OFL, 30 KB) | `clamp(1.0625rem, 1rem + .25vw, 1.1875rem)`, leading 1.55 | Max 65ch |
| Lead | Instrument Sans 400 | `clamp(1.1875rem, 1.05rem + .5vw, 1.4rem)` | Max 44ch |
| Small | Instrument Sans 500 | 0.9375rem | Captions, help |

Sentence case everywhere (D21). No eyebrows, no all-caps labels, no monospace.

## Space and layout

- 4 px base: `--s1 4` · `--s2 8` · `--s3 12` · `--s4 16` · `--s5 24` · `--s6 32` · `--s7 48` · `--s8 64` · `--s9 96`.
- Page width: content max 1280 px, side gutter `clamp(16px, 4vw, 48px)`. Section gap 96–160 px desktop, 56–72 px phone.
- `.board` is a 12-column grid (gap 16 px desktop); on phones every page has its own single-column composition, and card rows become **horizontal swipe rows** (scroll-snap) where they would otherwise stack into a long column.

## Radius and depth

- Buttons, chips, toggles: fully round (`999px`). Cards, panels, 3D stage: `14px`. Inputs: `10px`.
- No shadows on things at rest. Only things that float get one: the mobile menu sheet, the review dialog, the phone bottom bar (a 1 px top line instead), the WhatsApp button.

## Buttons (always a shape, never plain text)

| Variant | Rest | Hover (pointer devices) | Pressed | Focus | Disabled |
|---|---|---|---|---|---|
| **Primary** `.btn` | accent fill, on-accent text | `--accent-press` fill | `scale(.97)` + press colour | 3 px ink ring, 3 px offset (paper gap) | 45% opacity, no press |
| **Secondary** `.btn--line` | transparent, 2 px ink outline, ink text | ink fill, paper text | `scale(.97)` | same ring | 45% opacity |
| **Quiet** `.btn--quiet` (kept for old markup) | = secondary | | | | |
| **Danger** `.btn--danger` | danger fill | darker | `scale(.97)` | same ring | |
| **Text button** `.text-btn` | underlined text **with** a 2 px outline pill on hover/focus; only for "Edit" inside the review dialog and similar inline actions | | | | |

Height 48 px (52 px in the phone bar). Icons 18 px, gap 10 px. Labels never wrap (`white-space: nowrap`). Link cards end in a visible "See what's included →" line in the accent, on every width.

**Theme switch:** a two-part segmented control, *Light* and *Dark*, the active half filled with ink; on narrow headers the words hide and the sun/moon icons remain (each 44 × 44). It follows the device until the visitor picks, and remembers the choice (D19).

## Fields

2 px `--field-line` border on `--paper`, radius 10, min height 52, 16 px+ text (no iOS zoom). Focus: border turns ink + 3 px ring. Error: danger border + message under the field (`.err`), and the form's summary moves focus to the first error.

## Motion

- Easing: `--ease-out: cubic-bezier(.23,1,.32,1)` for entrances and presses; `--ease-in-out: cubic-bezier(.77,0,.175,1)` for things moving on screen. Never ease-in.
- Durations: press 120–160 ms, hovers 160 ms, menus/dialogs 240 ms, section reveals 500 ms (16 px rise + fade, once).
- Animate transform and opacity only. Hover rules live inside `@media (hover: hover) and (pointer: fine)`.
- Page transitions: the browser's cross-document View Transitions (`@view-transition { navigation: auto }`), a plain cross-fade; off under reduced motion.
- **3D hero (`HeroCounter`)**: Three.js, loaded after first paint in idle time, only when the stage is near the viewport and WebGL works. One canvas, paused off screen and when the tab is hidden, pixel ratio ≤ 1.25 on phones and ≤ 1.75 on desktop, fewer notes on phones. Drag tilts; the Before/After switch moves the notes (ease-in-out, ~1.1 s, staggered). It plays once on its own, then belongs to the visitor. **Reduced motion, no WebGL, no JavaScript:** a still drawing of the same moment; the Before/After switch still swaps the drawings.
- Nothing loops forever. Removed: the marquee animation, the auto-advancing message board.

## Phone (≤ 760 px) is its own layout (the bottom bar also covers tablets, ≤ 900 px)

- Header: wordmark, theme switch (icons), menu button. The enquiry button lives in the **bottom bar** with WhatsApp (52 px, thumb reach), which replaces the floating WhatsApp bubble; the bar hides on `/enquiry` (the form has its own buttons).
- First screen: headline, one sentence, one button, then the 3D stage below it.
- Services, products, reviews: swipe rows with snap. Steps: a plain vertical list.
- Every target ≥ 44 × 44. `touch-action: manipulation`, no tap flash, `viewport-fit=cover` with safe-area padding on the bar.

## Honesty rules (unchanged)

Examples in the 3D scene are labelled "Example only". No invented clients, reviews or numbers; empty catalogue sections are hidden on the homepage instead of showing "coming soon" tiles.
