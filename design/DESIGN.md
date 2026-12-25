---
name: "MSFLIX"
description: "Dark-first desktop web streaming design system for MSFLIX with obsidian cinema surfaces, Bebas Neue + Inter typography, signature #E50914 brand red accents, and scroll-adaptive navigation."
---

## Overview

MSFLIX is a dark-first desktop web streaming platform designed around immersive visual discovery, effortless browsing, and distraction-free playback. Across the Hero home, Top 10 & Collections, Categories, History, Empty My List, and Full Title Detail screens, the interface pairs deep obsidian surfaces with full-bleed cinematic imagery and a single vivid brand red (`#E50914`) reserved for identity, primary CTAs, and active navigation indicators.

- **Brand personality:** Cinematic, direct, modern, effortless.
- **Target audience:** Desktop web viewers (`1280px+`) browsing curated rows, Top 10 rankings, genre categories, watch history, and detailed episode guides.
- **Design style:** Dark Cinema — layered charcoal-obsidian surfaces (`#141414` → `#181818` → `#232323`), transparent-to-black scroll-adaptive top navbar with a `2px` red active underline, 16:9 landscape and vertical poster grids, and high-contrast white typography.

## Colors

The palette pairs deep neutral charcoal surfaces (`#141414` → `#181818` → `#232323`) with crisp white (`#FFFFFF`) and muted light grey (`#B3B3B3`) typography, plus signature MSFLIX red (`#E50914` / `#EB3942`) for brand identity, primary actions, active navbar underlines, and `"Adicionado hoje"` / `"MS"` badges.

- **Brand Red (`brand-red`):** Reserved for the MSFLIX logo/icon (`#E50914`), primary `"ASSISTIR"` CTA buttons, active navbar underline (`border-b-2 border-brand-red`), and `"Adicionado hoje"` status badges.
- **Dark Surfaces:** Layered neutral charcoal tones (`#141414` → `#181818` → `#232323` → `#262626` → `#2A2A2A`) separate cards, detail panels, and hover states without heavy borders.
- **Navbar Backdrop:** Transparent over the full-bleed hero at `scrollY === 0`, transitioning smoothly to solid `#000000` when fixed at the top on scrolled catalog pages.

```yaml
colors:
  brand-red: "#E50914"
  on-brand-red: "#FFFFFF"
  status-new: "#46D369"
  dark:
    primary: "#EB3942"
    on-primary: "#151515"
    primary-container: "#E50914"
    on-primary-container: "#FFFFFF"
    secondary: "#E5E5E5"
    on-secondary: "#141414"
    background: "#141414"
    on-background: "#FFFFFF"
    surface: "#141414"
    surface-container-low: "#181818"
    surface-container: "#232323"
    surface-container-high: "#262626"
    surface-container-highest: "#2A2A2A"
    on-surface: "#FFFFFF"
    on-surface-variant: "#B3B3B3"
    outline: "#545454"
    outline-variant: "#333333"
    error: "#EB3942"
    on-error: "#151515"
  light:
    primary: "#C11119"
    on-primary: "#FFFFFF"
    primary-container: "#E50914"
    on-primary-container: "#FFFFFF"
    secondary: "#333333"
    on-secondary: "#FFFFFF"
    background: "#FAFAFA"
    on-background: "#141414"
    surface: "#FAFAFA"
    surface-container-low: "#F4F4F5"
    surface-container: "#ECECEF"
    surface-container-high: "#E5E5E5"
    surface-container-highest: "#DCDCDC"
    on-surface: "#141414"
    on-surface-variant: "#545454"
    outline: "#808080"
    outline-variant: "#D2D2D2"
    error: "#C11119"
    on-error: "#FFFFFF"
```

## Typography

A bold condensed display and clean geometric-grotesque pairing keeps hero titles impactful and catalog rows effortlessly scannable. **Bebas Neue** anchors hero display titles (`display-tv`, `display-lg`) and hollow outlined Top 10 ranking numerals (`1`–`6`); **Inter** handles top navigation links, section headlines, episode lists, metadata, badges, and timecodes (`tabular-nums`).

```yaml
typography:
  display-lg:
    fontFamily: "Bebas Neue"
    fontSize: 55px
    fontWeight: 400
    lineHeight: 60px
    letterSpacing: 0.5px
  display-lg-mobile:
    fontFamily: "Bebas Neue"
    fontSize: 36px
    fontWeight: 400
    lineHeight: 40px
    letterSpacing: 0.25px
  display-tv:
    fontFamily: "Bebas Neue"
    fontSize: 112px
    fontWeight: 400
    lineHeight: 116px
    letterSpacing: 1px
  headline-lg:
    fontFamily: "Inter"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 36px
    letterSpacing: -0.25px
  headline-tv-lg:
    fontFamily: "Inter"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 44px
    letterSpacing: -0.3px
  headline-md:
    fontFamily: "Inter"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.15px
  headline-tv-md:
    fontFamily: "Inter"
    fontSize: 28px
    fontWeight: 600
    lineHeight: 36px
    letterSpacing: -0.2px
  title-md:
    fontFamily: "Inter"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-tv:
    fontFamily: "Inter"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 30px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Inter"
    fontSize: 17px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  body-tv:
    fontFamily: "Inter"
    fontSize: 22px
    fontWeight: 400
    lineHeight: 30px
    letterSpacing: 0px
  body-md:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0.1px
  label-tv:
    fontFamily: "Inter"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: 0.1px
  label-sm:
    fontFamily: "Inter"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.2px
```

## Layout & Spacing

Desktop web screens (`1280px+`) use full-width fluid sections with `48px` (`page-margin`) horizontal padding on large viewports, `32px` on tablet, and `16px` on mobile, anchored on an `8px` base grid.

- **Top Navbar:** Fixed or overlaid header with MSFLIX logo (`h-8 sm:h-9`), 6 primary links (`Início`, `Séries`, `Filmes`, `Novidades`, `Minha lista`, `Idiomas`) with a `2px` `brand-red` bottom border on the active route, and right utility icons (Search, Notifications, Profile switcher).
- **Hero Banner:** Full-bleed `min-h-[680px]` container with dual directional dark gradients (`from-dark-surface/85` vertical and `from-dark-surface/95` horizontal) ensuring legible text over photography.
- **Content Rows & Grids:** 6-column responsive grids (`grid-cols-2 sm:grid-cols-3 lg:grid-cols-6`) with `8px`–`16px` gutters (`gap-gutter-sm` / `gap-gutter-md`) for both 16:9 landscape cards (`aspect-video`) and Top 10 numbered poster cards (`h-44 sm:h-48`), plus `40px` (`gap-section`) vertical spacing between rows.
- **Detail & Utility Pages:** Full-page title details stack hero backdrop, metadata/cast split, episode list rows, and `"Títulos semelhantes"` grid; utility pages (Categories, History, Empty My List) center or structure content cleanly below the top navigation.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 40px
  page-margin: 48px
```

## Elevation & Depth

Depth is conveyed through subtle tonal surface shifts, directional hero scrims (`bg-gradient-to-t` / `bg-gradient-to-r`), and crisp hairline borders (`1px solid outline-variant`) rather than heavy drop shadows. Interactive cards highlight with a `2px` focus ring (`focus-visible:ring-2 focus-visible:ring-dark-on-surface` or `ring-brand-red`).

## Shapes

Cards, buttons, and inputs use subtle, modern rounded corners (`6px` `rounded-sm` for thumbnails, buttons, and profile avatars; `12px` `rounded-md` for elevated panels; `9999px` `rounded-full` for icon buttons and pagination indicators).

```yaml
rounded:
  sm: 6px
  DEFAULT: 10px
  md: 12px
  lg: 16px
  full: 9999px
```

## Motion & Micro-interaction

Interactions feel immediate and tactile. Poster and episode cards scale smoothly (`group-hover:scale-105`) within `overflow-hidden` frames; hover/focus color shifts use `150ms ease-out` (`duration-state-change`); surface transitions and navbar scroll opacity changes run smoothly at `220ms`–`300ms`. Full keyboard arrow navigation (`ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`) moves focus spatially across `.nav-item` elements.

```yaml
motion:
  state-change:
    duration: 150ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

All UI copy is written in natural Brazilian Portuguese (`pt-BR`), kept concise, scannable, and free of marketing fluff.

- **Tone of voice:** Direct, cinematic, helpful.
- **Capitalisation:** Sentence case for row headings (`"Sua próxima escolha"`, `"Minha lista"`, `"Top 10 filmes hoje no Brasil"`), uppercase for primary hero display titles and primary action buttons (`"BREAKING BAD"`, `"ASSISTIR"`, `"MAIS INFORMAÇÕES"`, `"VER TUDO"`).
- **Terminology:** Use `"Série"` and `"Filme"` consistently for media type labels; `"MSFLIX"` for brand references; `"Minha lista"` for saved titles.
- **Empty states:** Clear, friendly Brazilian Portuguese guidance (e.g. empty `"Minha lista"`) with a direct CTA back to browse the catalog.

## Components

Component implementations live as individual HTML sticker sheet files in `components/`. Each file contains the canonical, styled HTML components with `<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-interactive`, `card-interactive-resting`
- **Searchbar** → `@components/searchbar.html` — `searchbar-standard`
- **Typography** → `@components/typography.html` — `typography-display`, `typography-body`, `typography-label`
