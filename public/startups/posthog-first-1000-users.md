---
title: How PostHog got its first 1,000 users, step by step
description: James Hawkins's account of taking PostHog from idea to 1,000 users in about four months, turned into 21 ordered steps and 8 lessons.
slug: posthog-first-1000-users
date: 2026-12-16
updated: 2026-12-16
author: Zack Novosad
generator: Claude Code
source:
  title: How we got our first 1,000 users
  url: https://posthog.com/founders/first-1000-users
  author: James Hawkins
  publisher: PostHog
  published: 2024-06-21
  accessed: 2026-12-16
  series: Part 1 of 3. Parts 2 and 3 were not published as of 2026-12-16.
related_sources:
  - title: The time before YC
    url: https://posthog.com/blog/before-yc
    published: 2019-09-01
  - title: Pivot to PostHog
    url: https://posthog.com/blog/pivot-to-posthog
    published: 2020-02-25
  - title: After the HN launch
    url: https://posthog.com/blog/after-the-hn-launch
    published: 2020-03-01
  - title: Your product ideas probably suck (that's ok)
    url: https://posthog.com/newsletter/validating-product-ideas
    published: 2025-12-09
  - title: An engineer's guide to talking to users
    url: https://posthog.com/newsletter/talk-to-users
    published: 2024-04-25
  - title: What we learned about hiring from our first five employees
    url: https://posthog.com/founders/posthog-first-five
    published: 2024-04-15
labels:
  - type/breakdown
  - domain/startups
  - topic/go-to-market
  - topic/idea-validation
  - topic/pricing
  - topic/user-acquisition
  - stage/pre-pmf
  - source/series
taxonomy_version: 1
humanizer: blader/humanizer 5.0.0
language: en
status: published
canonical: https://zack.md/startups/posthog-first-1000-users.md
---

# How PostHog got its first 1,000 users, step by step

PostHog's CEO, James Hawkins, wrote this up as Part 1 of a three-part series. Parts 2 (1,000 to 10,000 users) and 3 (to 100,000) are still marked "coming soon", so this note covers Part 1 plus the early posts it links to.

They started writing code on January 23, 2020, launched on Hacker News on February 20, and passed 1,000 users in May 2020, about four months in.

## Before building: pick a real problem

1. Keep a written list of problems you have run into yourself. Theirs was a three-page Google Doc. Writing an idea down means you can stop talking about it and get back to work.
2. Check the problem is real by talking to people. Hawkins booked two meetings a day, five days a week, through his network, introductions, local communities and LinkedIn. Ask whether they have had the problem and how they deal with it today. Asking whether they like your idea tells you nothing. If it isn't a "hair on fire" problem for them, try the next idea.
3. Notice when an idea is failing, and pivot. They pivoted five times. One idea had 15 sales leaders say they would use it; one clicked the link and nobody logged in. Another lost five friendly customers in a row on price.
4. Before you build, know who your users are and how you will reach them.

## Weeks 1 to 4: the first 10 users

5. Give yourself a hard deadline. Their plan was one month to build it and get it used, or pivot again. They worked from 9am until somewhere between midnight and 3am, seven days a week.
6. Make the big product decisions up front.
   - Pick an audience the incumbents neglect. Competitors sold to product managers and executives, so PostHog built for developers.
   - Answer the reasons people won't trust you. Self-hosting and an MIT open source license dealt with data control. A public company handbook made two founders look like a real company.
   - Make setup easy. Autocapture meant users didn't have to instrument events by hand.
   - Don't charge at launch. It let them move fast, and early users forgave bugs. Hawkins says this only worked because competitors already made around $100m in revenue and venture funding was available. If you are bootstrapping or entering an unproven market, charge sooner.
7. Start with friends, and onboard them by hand. A real person surfaces edge cases an imagined one won't. They created accounts by editing the database and set people up over Slack, WhatsApp or in person.
8. Ask experienced founders for advice. The founders of GitLab, Mattermost, Docker and Sentry all agreed to talk. Their advice was to build the community first, because inbound interest follows usage.

## Up to a couple of dozen users: make it work for strangers

9. Make signup self-serve, even if the method won't scale. Theirs was a one-click Heroku deploy.
10. Reach people you don't know: more contacts, introductions, groups you belong to and cold LinkedIn messages. Keep each message to two or three sentences and say what you want.
11. Measure repeat usage. If people sign up and don't come back, you have found a real problem without solving it. Watch people use the product, ask them about it and work out why some return. If you can't fix it, start over.
12. Spend a little on reach before launch. About $1,000 of display ads put the product in front of developers and turned up bugs.

## Week 5: the public launch

13. Launch once two things are true: people can sign up and use the product without your help, and strangers have signed up and found it useful.
14. Launch on Hacker News with the documentation and SDKs finished. They set targets of 500, 700 and 1,000 GitHub stars. In practice they got 300 deployments in two days, more than 200 signups, 800 stars within a week, and issues and pull requests from people they didn't know.
15. Add a small paid push. About $2,000 promoting the repo on Twitter, on top of the Hacker News launch, got it onto GitHub trending. Use common repo tags; their niche tags kept them hidden until they changed them.
16. After the spike, work on keeping people. They met customers in person where they could, ran informal Slack or WhatsApp groups with them, wrote down everything they learned, and held a weekly retrospective with short standups.

## Months 2 to 4: from launch to 1,000 users

17. Find out why people like you. Ask how they heard about you, why they signed up and why someone recommended you. From the answers, list what users love, how to scale it, and anti-goals to avoid. For PostHog this meant more features engineers wanted to self-host, such as feature flags.
18. Write about what you're doing. Developers don't want a sales pitch, so Hawkins wrote about the pivots and the move to San Francisco for YC. Those posts reached the Hacker News front page several more times.
19. Test pricing two ways. Ask existing users and your community whether they would pay. Put up a pricing page that lists the paid features and embeds your calendar, then learn on each call what people want. Refine an internal pricing doc, then publish a pricing table and take cards. Conversion rose with each step toward self-serve, and new visitors bought more readily than existing free users.
20. Launch the hosted version with as little friction as you can. PostHog Cloud went live in April 2020: sign up, paste a snippet, a limited free tier and a 30-day trial with no card required, which Hawkins says "massively increased conversions." They passed 1,000 users in May 2020.
21. Hire from your users and community. The first hires came from a side project posted on Hacker News, the first person to apply for a job, and an Uber data engineer who starred the GitHub repo. Each did paid trial work before being hired.

## What Hawkins says he learned

1. Deadlines are motivating.
2. Plan how you will find your first users before you build.
3. Early on, optimize for learning over revenue. Onboarding users by hand teaches you a lot, so don't rush to self-serve.
4. A dozen people who keep coming back matter more than hundreds of signups. Hold the big launch until users stick.
5. Ask for meetings in two or three sentences, and say whether you want feedback or a sale.
6. Reply to users fast, within about 30 seconds.
7. New users are more likely to pay than people who have been using you for free.
8. Publishing prices makes people take the product more seriously. Usage rose each time PostHog added pricing to a product.
