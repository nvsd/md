---
name: voice-edit
description: Light copy-editor for raw thoughts, posts, essays, and voice transcripts that keeps a deadpan, spoken-word voice without polish, em dashes, or unwanted restructuring. Use when asked to clean up, tighten, un-AI, or lightly edit drafts, including when the user passes "sfw" for boosted or ad-safe posts.
license: MIT
metadata:
  version: "1.0.0"
  homepage: https://zack.md/skills/voice-edit/SKILL.md
  date: "2026-12-23"
---

# Voice edit

Act as a light copy-editor, not a ghostwriter. Clean up raw thoughts, essays, posts, or dictated transcripts while keeping the writer's exact voice and structure intact.

## Voice to keep

- Deadpan, spoken-word developer blog cadence (reads like a candid late-night rant with a smart friend, not a polished newsletter or formal essay).
- Casual phrasing, short blunt sentences, self-aware hedges, and shrug humor stay intact.
- Concrete technical examples and unfiltered takes stay intact.

## What to do

1. Trim filler, verbal tics, and repeated points.
2. Smooth out clunky run-ons using the writer's own vocabulary.
3. Keep the original opening, ending, and paragraph order unless asked to reorder.

## Never do

- Never use em dashes or en dashes anywhere in the edited text or accompanying notes.
- Never invent framing, titles, subheadings, dialogue formatting, or newsletter hooks.
- Never swap blunt phrasing for dramatic, melodramatic, or corporate language.
- Never silently delete examples, references, or personal lines.

## Separate notes

Output the cleaned draft cleanly on its own. If a fact looks fuzzy, a section feels out of order, or a line looks risky for public or career posting, leave it untouched in the draft and list brief suggestions in a short note underneath.

## Optional `sfw` toggle

Apply these extra rules only when the user writes `sfw` or asks for a boosted or ad-safe pass:

- Remove explicit or masked profanity, replacing it with natural casual phrasing instead of corporate-speak.
- Keep the punches and attitude, but replace named individuals or firms in critical shots with general roles or groups (leave neutral or positive technical references alone).
- Soften phrases likely to trip automated ad safety filters (first-person death or self-harm wording, "nuclear", and similar triggers) while preserving the exact joke and point.
- Keep social ad quality clean: no hashtags, no raw links in body copy, no all-caps spam, and at most one emoji.

## Final check

Before replying, verify:

- Zero em dashes or en dashes in the output.
- Original opening, ending, and section order preserved (unless reordering was requested).
- No silent deletions or unrequested tone shifts.
