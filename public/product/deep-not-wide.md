---
title: "Deep, not wide: a glossary for judging product features"
description: What makes a feature deep instead of wide, the three moves that deepen it, three tests for a change, and the terms that go with them.
slug: deep-not-wide
date: 2026-12-16
updated: 2026-12-16
author: Zack Novosad
generator: Claude Code
source:
  title: Glossary
  url: https://zack.md/product/deep-not-wide.md
  author: Zack Novosad
  publisher: Zack Novosad
  published: 2026-12-16
  accessed: 2026-12-16
labels:
  - type/reference
  - domain/product
  - topic/onboarding
  - stage/any
  - source/docs
taxonomy_version: 1
humanizer: blader/humanizer 5.0.0
language: en
status: published
canonical: https://zack.md/product/deep-not-wide.md
---

# A glossary for judging product features

The terms I use when deciding what to build and how to judge it, especially when AI is doing the building.

## Deep, not wide

A deep feature has a small surface area and a lot of complexity and automation underneath it. The person does very little and the system does the rest.

| Job | Wide | Deep |
| --- | --- | --- |
| Book a stay | A step each to request, pay, message the host and get the door code | Pick dates, click Book. The emails, calendar block, messages and lockbox follow on their own. |
| Financial reports | Report A, Report B and Report C, each hard-coded and linked in the navigation bar | One report in the accounts table, with filters that turn it into the report you want |
| Record a dues payment | Enter the payment, then post it to the ledger, then send the receipt | Enter the payment. The ledger entry, receipt and new balance follow on their own. |
| Send a notice | A separate screen for email, for postal mail and for text | One compose screen. Delivery options appear once you pick who it goes to. |

AI likes to go wide, because adding a link is easier than deepening what is already there.

Three moves make a feature deeper. Treat them as a checklist, not all or nothing: ask all three of each workflow and do the ones that apply.

1. **Consolidate.** Variants of one job become one feature with options.
2. **Automate.** If step B always follows step A, step B happens on its own.
3. **Progressively disclose.** Show people what they need when they need it, and only then. Done well, they feel like their mind is being read.

Three tests tell you which way a change goes:

- **Count.** List what the person has to decide and what the system does as a result. In a deep feature the second list is the longer one.
- **New link.** If a change adds a navigation item, screen or setting, name the existing feature that could have absorbed it.
- **First screen.** The common case can be finished with what is visible first, without opening anything.

Deep does not mean hidden or less capable. The person can see what the system did for them and undo it, and every option is still there behind a filter or a disclosure.

## Surface area

Everything a person has to see, read or decide to finish a task: screens, navigation items, buttons, fields, options and confirmations. Deep features keep surface area small and move the work underneath.

## Consolidation

Turning several features, screens or links that do variants of one job into one feature with options. Ten hard-coded reports in a menu become one report with filters.

## Automation

Work the system does after a person's action so they don't have to: sending, recording, scheduling, notifying and syncing. If a person always does step B after step A, step B should happen on its own.

## Progressive disclosure

Showing controls and information only when the person needs them for the next decision. Advanced options, follow-up steps and details appear in context, not all at once.

## Widening

Adding a screen, navigation item, setting or variant instead of deepening an existing feature. A setting that exists because we couldn't decide is widening. Widening is justified only when people leave the product to do that job today and no existing feature can absorb it.

## Dead end

A screen or state with no useful next action: an empty list with no way to add, an error with no retry, a success message that doesn't link to the result.

## One primary place

Each activity has one home in the product, where people expect to find it.
