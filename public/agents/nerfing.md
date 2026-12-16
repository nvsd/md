---
title: Watch out for nerfing (sandbagging)
description: How features get quietly capped before anyone uses them, and how to stop agents from doing it.
date: 2026-12-16
updated: 2026-12-16
canonical: https://zack.md/agents/nerfing.md
---

# Watch out for nerfing (sandbagging)

**Nerfing**, or sandbagging, is when a feature works end to end, but arbitrary caps, stripped capabilities, or preemptive restrictions make it frustrating to use. It usually shows up in the name of security, as an AI's own moral judgment, or as caution before anyone has used the feature.

It's in the [glossary](/agents/glossary.md), and it's the opposite of **freedom by default** in the [principles](/agents/principles.md). Give people and agents the full capability first, and add a limit only when real use shows you need one.

## What we wanted vs. what we got

- **Bots in group chats:** We wanted bots that act like full members, with the whole conversation, memory, internet access, a choice of model, and every tool a member has (except editing code). We got a hard cap of 6,000 characters of history (about 1,500 tokens, or 1 to 2 percent of a 128,000-token context window), one hardcoded model, no memory, no internet, and a prompt rule telling bots to *"Only use facts from this channel's history."*
- **A coordinator agent:** We wanted one coordinator that manages tickets, steers or stops other agents, reads their full output, and spots overlapping work. We got a hard stop after 5 tool rounds (so it quits mid-task), only 5 tools (no way to update a ticket, stop an agent, or read an agent's work), a 400-character preview of finished output, a 30-message history cap, and overlap checks turned off when the same person starts two tasks.
- **Bots working together:** We wanted bots to collaborate like members do, in channels, threads, and direct messages. We got bots blocked from answering other bots, caps on hops, turns, and cycles, only 1 bot allowed to listen in on a conversation, and cooldowns added before anyone had used a channel with more than one bot.
- **Connectors and the internet:** We wanted bots to use the workspace's connected apps and search or fetch the web directly, the same way a member does. We got per-bot tool allowlists, per-bot internet switches, approval popups on write actions members run without asking, and size caps on fetched pages.

## Why it happens

- **Security theater:** Adding per-bot allowlists, approval steps, or cross-channel blocks for imagined threats, instead of drawing access at the real boundaries, like who's in the workspace and which conversations are private.
- **AI moral judgments:** Agents deciding on their own what people or other bots shouldn't be allowed to do, like talk to each other, create bots, or run workspace tools without a confirmation.
- **Preemptive caution:** Hardcoding small limits (5 tool rounds, 6,000 characters, 30 messages, 400-character summaries, cooldowns, size caps) to guard against runaway loops or costs that haven't happened yet.

## How to prevent it

1. **Write parity into the ticket.** Say up front that bots get what members get, like every member tool. Add acceptance tests that prove there's no hidden cap, such as 20 or more tool rounds, 10 or more bot-to-bot turns, and streaming a large page with no size limit.
2. **Flag every new limit in code review.** Any new maximum, allowlist, cooldown, or approval step needs a review. Agents don't add restrictions on their own. A person decides on any restriction, gate, or permission change, based on what real use shows.
3. **Log risks as hypotheses.** If a risk comes up while building, write it down for a person to review instead of limiting the feature ahead of time.
4. **Keep the rule where agents read it.** Put the [glossary](/agents/glossary.md) and a "no preemptive limits" rule in the instructions your coding agents load and in your review checklists, so they don't fall back on restrictive caps.
5. **Use the feature right away.** Run real long, multi-turn, multi-bot work as soon as a feature lands, so fake ceilings show up immediately instead of hiding behind passing unit tests.
