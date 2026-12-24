---
name: wide-research
description: Spawn 20 parallel fast research agents to map every practical and academic way people have solved a problem, then synthesize the full solution space. Use when exploring a hard design, architecture, algorithm, or product problem and you want broad coverage before picking an approach.
license: MIT
metadata:
  version: "1.0.0"
  homepage: https://zack.md/skills/wide-research/SKILL.md
  date: "2026-12-24"
---

# Wide research

Spawn **20 fast, mid-range subagents in parallel** to research every practical and academic way people have solved a problem, then combine their findings into one map of the solution space.

## Rules

1. **Always fan out to 20 parallel agents.** Don't collapse this into 1 to 3 agents or sequential web searches.
2. **Use a fast, low-cost model for every worker.** Save the strongest model for the coordinator that synthesizes the results.
3. **Give each agent a distinct, non-overlapping lens** so the 20 agents don't all return the same top 5 search results.
4. **Keep workers read-only** using web search, docs, and codebase reading tools. Workers never edit files.
5. **Keep each worker's output short** (about 250 to 350 words) so the final synthesis stays sharp.

## The 20 lenses

Adapt the wording of each lens to the user's specific problem.

### Practical and industry (agents 1 to 10)

1. **Production engineering blogs:** How large engineering teams solve this at scale.
2. **Open-source implementations:** Leading repositories, libraries, and architectural patterns.
3. **Practitioner war stories:** Hacker News, Reddit, Discord, and startup workarounds that actually shipped.
4. **Reverse-engineering and teardowns:** Undocumented protocols, wire captures, and teardowns of commercial products.
5. **Adjacent industries:** How unrelated fields (games, high-frequency trading, telecom, embedded systems, compilers, and databases) solved the same core problem.
6. **Classic and historical systems:** Pre-2015 solutions (Unix, Erlang, Smalltalk, Plan 9, Lisp machines, and classic databases).
7. **Cloud, edge, and durable execution:** Serverless, actors, workflows, queues, and edge-native designs.
8. **Local-first and client-side:** Offline-first apps, conflict-free replicated data types, peer-to-peer designs, browser storage, WebAssembly, and sync engines.
9. **Postmortems and failure modes:** Benchmarks, outages, and why popular approaches break in production.
10. **Minimalist and brute-force:** "Worse is better," zero-dependency, single-file database, or dumb-simple approaches that beat complex ones.

### Academic and theoretical (agents 11 to 20)

11. **Foundational papers and textbooks:** Seminal citations and canonical abstractions.
12. **Recent frontier papers:** Preprints and conference papers from the last 2 to 3 years.
13. **Programming language theory and formal methods:** Type systems, effect systems, state machines, invariants, and formal verification.
14. **Systems and distributed-systems literature:** Approaches from top systems, networking, and database conferences.
15. **Human-computer interaction and collaboration research:** Human factors, multiplayer collaboration, and cognitive load studies.
16. **Multi-agent and control theory:** Planning, routing, reinforcement learning, feedback loops, and agent-harness research.
17. **Security and capability systems:** Object capabilities, sandboxing, isolation boundaries, and threat models.
18. **Algorithms and theoretical bounds:** Data structures, approximation algorithms, impossibility results, and lower bounds.
19. **Game theory, queuing, and operations research:** Scheduling, backpressure, mechanism design, and resource allocation.
20. **Paradigm inversion:** Approaches that remove or reframe the problem instead of optimizing the obvious formulation.

## Worker prompt template

Give each of the 20 workers a short prompt:

```text
Problem: <exact user problem>
Your lens (#N): <assigned lens>

Research how people have solved this problem strictly through your assigned lens.
Use web search to find real papers, repositories, products, or systems (no generic advice).
Return at most 300 words with:
1. 2 to 4 distinct concrete approaches (name and core mechanism)
2. Real citations (paper titles, repositories, products, or links)
3. Key tradeoffs and when this approach breaks
```

## Final synthesis format

Once all 20 workers report back, deduplicate and present:

1. **Taxonomy of the solution space:** Group all distinct approaches into clean families.
2. **Comparison table:** `Approach | Core mechanism | Best when | Fatal flaw | Real examples`.
3. **Non-obvious gems:** The 3 to 5 highest-leverage ideas from adjacent fields, historical systems, or papers that most teams overlook.
4. **Recommendation:** Which approach (or mix) fits the user's constraints best, and why.
