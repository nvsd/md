---
title: Taxonomy for zack.md notes
description: The closed set of labels every note on zack.md must use, and the rules for applying them.
taxonomy_version: 1
date: 2026-12-16
updated: 2026-12-16
canonical: https://zack.md/agents/taxonomy.md
---

# Taxonomy for zack.md notes

Every note carries a `labels` list in its front matter. A label is written `facet/value`, all lowercase, with hyphens between words. Only the values listed here are allowed. A note lives in the folder named for its `domain`, so a `domain/startups` note is at `/startups/<slug>.md`. To add a value, add it to this file first, raise `taxonomy_version` by one, and then use it.

## Rules

| Facet | How many per note |
|---|---|
| `type` | exactly 1 |
| `domain` | exactly 1 |
| `topic` | 1 to 4 |
| `stage` | exactly 1 |
| `source` | exactly 1 |

No free-form tags. No synonyms. Labels in a note follow the facet order above, and topics are listed alphabetically.

## Facets

### type

What kind of document the note is.

| Value | Use when the note |
|---|---|
| `breakdown` | turns a source into an ordered, step-by-step process |
| `summary` | condenses a source without imposing steps |
| `checklist` | is a list of yes/no items to work through |
| `reference` | collects facts, definitions or links to look up later |

### domain

The single field the note mainly belongs to.

| Value | Covers |
|---|---|
| `startups` | founding, validating and growing a new company |
| `product` | deciding what to build and for whom |
| `engineering` | building, running and scaling software |
| `marketing` | getting attention and demand |
| `sales` | turning demand into paying customers |
| `finance` | fundraising, pricing models, runway, unit economics |
| `leadership` | hiring, managing, culture, decision-making |
| `ai` | building with or on machine-learning models |
| `design` | interface, visual and interaction design |
| `personal` | habits, health, learning, career |

### topic

What the note is about. Any topic can pair with any domain.

| Value | Covers |
|---|---|
| `ai-agents` | agent design, tool use, evaluation |
| `community` | open source communities, forums, Slack and Discord groups |
| `content-marketing` | blogs, newsletters, writing as a growth channel |
| `customer-research` | user interviews, feedback loops, talking to users |
| `fundraising` | raising money, investors, accelerators |
| `go-to-market` | launches and the first channels to customers |
| `hiring` | finding, evaluating and onboarding people |
| `idea-validation` | testing whether a problem is real before building |
| `onboarding` | the first-run experience and activation |
| `open-source` | licensing, self-hosting, OSS business models |
| `pivots` | deciding to change direction and how |
| `pricing` | pricing models, packaging, monetization timing |
| `product-market-fit` | finding, measuring and keeping PMF |
| `retention` | repeat usage and churn |
| `self-serve` | users signing up and paying without talking to anyone |
| `user-acquisition` | getting the first and next users |

### stage

The company stage the advice is aimed at.

| Value | Means |
|---|---|
| `idea` | no product yet |
| `pre-pmf` | a product exists and is looking for fit |
| `pmf` | fit is found and the company is growing |
| `scale` | the company is large and optimizing |
| `any` | the advice does not depend on stage |

### source

The format of the original material.

| Value | Means |
|---|---|
| `article` | one blog post or essay |
| `series` | several linked posts read together |
| `video` | a talk or recorded video |
| `podcast` | an audio episode |
| `book` | a book or book chapter |
| `paper` | an academic or technical paper |
| `thread` | a social media thread |
| `docs` | product or API documentation |

## Example

```yaml
labels:
  - type/breakdown
  - domain/startups
  - topic/go-to-market
  - topic/user-acquisition
  - stage/pre-pmf
  - source/series
```

## Changelog

- v1 (2026-12-16): first version.
