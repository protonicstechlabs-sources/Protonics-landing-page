# Protonics design (D134)

The public site follows Sai's brand files in `Landing Page/docs/brand/`: `protonics-logo.png`, the dark/light homepage mockup `protonics-brand-mockup.png`, and the 3D atom marks `protonics-logo-dark.svg` / `protonics-logo-light.svg`. This replaces "The well-kept board" (D130). Every value lives in `src/styles/global.css`; change it there only.

## Logo

| File | Use |
|---|---|
| `src/components/Logo.astro` | Header, mobile menu, footer. Inline SVG; the wordmark takes the text colour, so one file serves both themes. Pass a unique `id`. |
| `public/brand/protonics-mark.svg` (1.6 KB) | The atom on its own. Also `public/favicon.svg`. |
| `public/brand/protonics-{horizontal,vertical}-{dark,light}.svg` (2.4 KB) | Lockups for use outside the site (documents, social). |
| `public/apple-touch-icon.png` | 180 × 180, mark on the dark background. |
| `public/og.png` | 1200 × 630 share image: lockup and the site tagline. |
| `public/brand/atom-{dark,light}.webp` (~17 KB) | The large hero atom, from Sai's 3D marks. Only the active theme's file loads. |

Never use the brand mockup's small texts "NEXT GEN DIGITAL SOLUTIONS" or "IDEAS → PRODUCTS → IMPACT".

## Colour

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#f3f3f0` | `#070b0c` | Page |
| `--surface` / `--surface-2` | `#e9eae6` / `#dde0da` | `#0f1517` / `#172124` | Cards, forms, hover |
| `--ink` | `#15191a` | `#eef2f1` | Text |
| `--muted` | `#515a58` | `#9eaba8` | Secondary text |
| `--accent` / `--accent-ink` | `#3d5c45` / `#fff` | `#9fc196` / `#0a120c` | Main button (sage), focus ring, highlights |
| `--teal` | `#2f6b63` | `#86c2b7` | Small accents from the logo (orbit dots) |
| `--line` | `#77837f` | `#5c6d6c` | Edges of outlined buttons and fields (≥ 3:1) |
| `--hairline` | `#d3d8d2` | `#1f2a2c` | Card borders, header rule (decorative) |
| `--band` / `--band-ink` | `#0b1112` / `#eef2f1` | `#030606` / `#eef2f1` | Dark bands (work, mobile menu) |

Contrast, measured (WCAG 2.2 AA): text on `--bg` 15.9:1 light, 17.5:1 dark; `--muted` on any surface ≥ 5.3:1; main button text 7.5:1 light, 9.5:1 dark; focus ring on `--bg` ≥ 6.7:1; `--line` on `--bg` 3.5–3.6:1.

## Type and spacing

- Jost (self-hosted, 400–700). Headings 700, letter-spacing −0.025em, line-height 1.02. Hero headline `clamp(2.4rem, 1rem + 4.6vw, 5.25rem)`.
- `--margin` `clamp(12px, 3vw, 48px)`, `--gap` 12px (8px on phones), `--radius` 20px for cards and forms, `--radius-sm` 12px for fields and messages.

## Components

- **Buttons:** pills, at least 48 px tall. `.btn` = sage fill. `.btn--quiet` = outline with a `--line` edge, filled on hover. Both lift 2px on hover.
- **Header:** logo, Services · Products · Our Work · Reviews · Contact, then the theme switch, "Your account" (outlined) and the main button. The theme switch shows a sun and a moon; the filled one is the theme in use.
- **Hero:** headline, intro and buttons on the left; the atom on the right with thin orbit lines. On phones the text comes first and the atom sits below, smaller. The atom floats slowly (9 s); the orbit lines turn (120 s). `prefers-reduced-motion` stops both.
- **Cards (`.tile`) and forms:** `--surface`, a `--hairline` border, `--radius` corners.
- **Fields:** a `--line` border, `--radius-sm` corners; focus adds a 2px `--accent` ring.
