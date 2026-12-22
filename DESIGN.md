---
name: Graph Studio
description: Dark instrument panel for exploring a graph built from documents or code
colors:
  bg: "#0b0c0e"
  surface: "#131417"
  raised: "#1a1b1f"
  ink: "#ecece9"
  ink-2: "#a1a3a7"
  ink-3: "#8a8c91"
  accent: "#c6f432"
  accent-ink: "#10120a"
  warn: "#ff5a36"
typography:
  ui: system-ui
  display-accent: "Iowan Old Style, Georgia (italic)"
  mono: "ui-monospace, Cascadia Mono"
rounded:
  control: 8px
  card: 16px
  dialog: 24px
spacing:
  grid: 4px
---

# Graph Studio

A survey instrument at night. Someone has a pile of documents or a repository and wants to see how it connects, then export it. The graph is the one lit thing on screen; everything around it is quiet.

## Direction
- **Character:** exact, calm, data-first. Not playful, not marketing.
- **Moment:** the graph canvas. Crisp coloured nodes, a few labelled hubs, quiet edges, a lime ring on the selection.
- **Signature:** mono micro-labels and keycaps (`/` to search). Used consistently, nowhere else decorated.
- **References:** instrument-panel dashboards with bento cards, hairline borders, big light numbers.

## Colour
- Surfaces step bg → surface → raised. Depth comes from the step and a 1 px hairline (`--line`, 8% white; `--line-strong`, 14%), never from shadows on the chrome.
- Three text roles: `--ink`, `--ink-2`, `--ink-3`. `--ink-3` (5.5:1 on surface) is for labels and meta only.
- One accent, lime. Allowed on: the primary button, the selected item or tab, the selection ring in the graph, links, focus ring. Text on it is `--accent-ink`.
- `--warn` orange only for the notice dot, errors and destructive states.
- Graph kind colours are the only other hues; each means one kind (see `src/lib/view.ts`).
- No gradients on the chrome, no gradient text, no purple, no glow on buttons, cards or tabs. No blur or glow anywhere; the graph is drawn crisp.

## Type
- UI in the system sans, weights 400 and 500 only. Sizes: 11 (mono label), 13 (secondary), 15 (body), 20 (card title), 28 (stat number), 40 (start headline).
- Numbers: `tabular-nums`, light weight at 28 px.
- Sentence case. No uppercase tracked labels, no italic for emphasis, except the one serif-italic accent phrase in the Start headline and the empty states.
- Mono for counts, kinds, paths, keycaps, file types.

## Shape and space
- 4 px grid for every margin, padding, gap and fixed height.
- Radius: 8 controls, 16 cards and panels, 24 dialogs. Inner radius = outer radius − padding (never below 4).
- Same thing, same size: all list rows share one height, all cards in a row share one padding (16 in panels, 20 to 24 in cards).

## Components
- **Button:** ghost (hairline) by default, one lime primary per screen, 8 px radius, hover = one surface step, press = scale 0.98.
- **Chip:** 11 px mono, 4 px radius, hairline border. **Keycap:** same, with a thicker bottom edge.
- **Card:** `--surface`, 1 px `--line`, 16 px radius.
- **Stat:** 11 px mono label over a 28 px tabular number. Real numbers only; no sparklines, no icons.
- **Ranked list:** the Analysis hubs may carry a thin 4 px bar per row, scaled to the largest value in that list. It compares rows to each other; it is not a trend and has no axis.
- **Tabs:** segmented control, selected tab on `--raised` with a hairline.
- **Dialog:** `--surface`, 24 px radius, scrim `rgba(0,0,0,.6)`.

## Motion
120 to 200 ms, one ease (`--ease`), colour, opacity and transform only. `prefers-reduced-motion` sets `--t` to 0.

## Don't
- Don't invent claims, metrics or sample numbers in copy.
- Don't use emoji, exclamation marks or hype words.
- Don't add a second accent hue or a second "moment" per screen.
- Don't change ids, aria attributes or visible text that tests or the desktop and web drivers rely on.
