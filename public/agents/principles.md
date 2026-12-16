---
title: Principles
description: Principles for building products with people and AI agents. Use them anywhere.
date: 2026-12-16
updated: 2026-12-16
canonical: https://zack.md/agents/principles.md
---

# Principles

How to build with people and AI agents. Shared terms are in the [glossary](/agents/glossary.md), and the [voice](/agents/voice.md) covers how to write.

**Ambition by default.** Start with the best experience you can imagine. Ask what someone could do if the hardest part disappeared. Ship the smallest complete experience that tests that idea. Then raise the ambition again.

## Earn the right to keep building

Revenue keeps the lights on. Earn it by making people more productive and building something they want to come back to. Put the experience first, then reliability, then speed. Make each feature deeper before adding another one.

Know who benefits, who pays, and what it costs to serve them. Measure whether people finish the job, come back, and pay enough to sustain it. Remove friction that costs you customers. Price expensive work so success is profitable.

## Buy or borrow before building

Look for a great open-source project or service first. Read the docs, check the license, and compare the experience, time to ship, running cost, and upkeep. Use the best fit. Credit the work you rely on, and send improvements back where you can.

Build your own when you can name the advantage users will feel or the business needs. Keep that reason next to the code.

## Freedom by default

Give people and bots room to use the full feature. Model access on real relationships, like who belongs to which workspace or conversation, but **never turn a permission off or restrict an agent, bot, or feature without the owner's explicit approval, twice**. Write a suspected problem down as a hypothesis. If it actually happens, try a better default, clearer feedback, or an undo first. Permissions are a last resort. When you do add one, record the evidence and when it can come out. See [nerfing](/agents/nerfing.md) for what goes wrong when you skip this.

Respect other people's data, private conversations, and explicit choices from day one.

## Make claims falsifiable

Make behavior observable, results checkable, and rules provable. Say what would change your mind. Put the shortest useful evidence where the decision gets made.

- **Product.** Name the outcome for the user, the signal that would show it improved, and the result that would make you rethink it.
- **Engineering.** State the rule the code must keep right next to it. Test its failure case in a way you can repeat. Trace a real action from request to result without recording private content.
- **Business.** Match up usage, revenue, and actual cost. Test the economics under heavy use.

For example, say you believe a "jump to message" feature helps people find the right message faster. Compare how long it takes to reach the right message with and without it. If people still ask for a link or land in the wrong place, rethink it. Separately, test that jumping into a private conversation reveals nothing about it to anyone outside.

## Start from first principles every time

Ask what you'd choose today if you owned none of the current code. Past investment gets no vote. Try new tools early, and test the assumptions that matter to your experience. Replace a weaker approach cleanly, including its tests and docs. Keep users' work safe. Retire old paths.

Before the next milestone, ask **what can people do now that used to be impossible, and what should become possible next?**
