<!--
  Scaffolded by ui-picker. Style pack: data-dense (Data Dense), target: vanilla.

  This file is the design contract for this project. Read it before adding UI.
  Regenerate with: npx ui-picker scaffold data-dense --target . --force
-->

# Data Dense

> Maximum rows per screen. Small type, tight rows, hairline rules, nothing decorative.

**Family:** screen · **Mood:** light, dense, data, compact, functional

## When to use this

Issue trackers, admin tables, financial and observability tools — anywhere the job is comparing many rows and the user is an operator who works in it daily. Density is a feature here: every pixel of chrome is a row someone cannot see.

## When *not* to use this

Marketing, onboarding, or anything a person uses once. The small type and tight spacing read as intimidating to a first-time user, and they are genuinely harder for anyone with low vision.

## The fingerprint

These are the things that make a surface read as this style. Miss them and it
reads as a generic template with the colours swapped.

1. 13px base and a 1.15 scale. The steps are close together on purpose; hierarchy comes from weight and colour, not size.
2. Tight rows — a table row is a single line of text plus 8px. Nothing is centred vertically in a tall box.
3. Hairline rules between rows, and a rule ring instead of a shadow. There is no elevation in this language.
4. Every number is tabular and right-aligned. Every unit is in the header, never repeated in the cell.
5. Sub-3px radius. Present enough to soften a corner, absent enough not to cost a pixel.
6. One violet accent, used for selection and the primary action and nothing else.

## Anti-patterns

- ❌ Padding added to 'let it breathe'. Breathing room is the thing this pack trades away deliberately.
- ❌ Drop shadows or card stacks — they add visual weight without adding information.
- ❌ Going below 12px to fit more in. 13px is already the floor for sustained reading; the next step is fewer columns.
- ❌ Colour-coded rows with no text label. Density makes colour-only encoding worse, not better, because the cues are smaller.

## Voice

Compressed to the noun. Column headers are one word. No sentence appears where a value would do.

## Type

| | |
|---|---|
| Prose | `"Inter"` |
| Mono | `"JetBrains Mono"` |
| Headings set in | sans at weight 600 |
| Scale ratio | 1.15 (minor third — UI-dense) |
| Body | 13px / 1.45 |
| Measure | 80ch |

## Geometry & elevation

Radius **3px**, border **1px**, gutter **8px**, max width **1600px**.

Shadow style: **ring** — a border ring instead of a cast shadow. Reads as a boundary, not a height.

## Colour

- Seed oklch(0.52 0.16 285) (cool, monochrome on the display RGB wheel).
- Neutrals carry hue 275° at chroma ≤ 0.006 — greys tinted toward the accent, which is what stops a palette reading as "colour dropped onto grey".

### Verified contrast

| Pair | Light | Dark | Floor |
|---|---:|---:|---:|
| `--fg` on `--bg` | 16.83:1 | 15.76:1 | 7:1 |
| `--fg` on `--surface` | 17.33:1 | 15.17:1 | 7:1 |
| `--fg` on `--bg-soft` | 15.64:1 | 14.86:1 | 7:1 |
| `--fg-soft` on `--bg` | 6.63:1 | 7.04:1 | 4.5:1 |
| `--fg-soft` on `--surface` | 6.83:1 | 6.77:1 | 4.5:1 |
| `--accent` on `--bg` | 5.67:1 | 7.29:1 | 4.5:1 |
| `--accent-strong` on `--bg` | 8.40:1 | 10.21:1 | 4.5:1 |
| `--accent-ink` on `--accent` | 5.67:1 | 7.05:1 | 4.5:1 |
| `--danger` on `--bg` | 5.86:1 | 6.03:1 | 4.5:1 |
| `--amber` on `--bg` | 4.60:1 | 9.91:1 | 4.5:1 |
| `--rule` on `--bg` | 1.31:1 | 1.54:1 | 1.2:1 |

## Using it

```html
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="components.css">
```

Paste the no-FOUC script from the bottom of `tokens.css` inline in `<head>`,
before the stylesheet link. Tailwind v4 users import `tailwind.css` instead.

## Provenance

- High-density operator tooling as a genre — issue trackers, spreadsheets, terminal-adjacent admin tables
- Financial terminal conventions: tabular figures, units in the header, hairline row rules

---

*`tokens.css`, `tailwind.css` and this file are generated from `pack.json`.*
*Edit the DNA and re-run `ui-picker build-packs`; `components.css` and `recipes/` are hand-written.*


---

## Working in this project

- **Never write a literal colour.** Every colour is a token in `ui/tokens.css`.
  If a value you need is not there, it is a missing role — add it to the token
  file, not to the component.
- **Never write a raw pixel size for type or space.** Use `var(--text-*)` and
  `var(--space-*)`; they come from this pack's scale.
- **Both themes, always.** Everything must work under `data-theme="light"` and
  `data-theme="dark"`. Check the dark one — it fails differently.
- **Check your work**: run `review_ui` over the files you wrote, or
  `npx ui-picker review <path>`.
