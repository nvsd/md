---
name: scientific-method
description: Run simple before-and-after experiments for anything, from code and prompts to product ideas and configs. Use when testing a hypothesis, checking whether a change actually helps, or iterating where "it didn't work" is a valid result.
license: MIT
metadata:
  version: "1.0.0"
  homepage: https://zack.md/skills/scientific-method/SKILL.md
  date: "2026-12-24"
---

# Scientific method

Test ideas with before-and-after measurements instead of guessing. Works for anything: performance tweaks, bug theories, prompts, refactors, interface changes, configs, or workflow ideas.

## Core rule

**A completely valid result is that it didn't work.**

Don't massage numbers, cherry-pick lucky runs, move the goalposts after seeing the results, or keep a change just because you wrote it. A clean negative result is a good experiment. It rules something out and saves time.

## Steps

### 1. State the question and hypothesis

Before changing anything, write down:

- **Question:** What are we trying to test or improve?
- **Hypothesis:** "If we change `<X>`, then `<Y>` will `<improve/change>` because `<reason>`."
- **Success bar:** What exact before-and-after difference counts as working, including a minimum gap if results can be noisy.

### 2. Lock the measurement and record Before

- Pick a concrete, repeatable check (a benchmark, test, timing, eval set, token count, error rate, or visual check).
- Run it **before** making any change and record the raw numbers or observations.
- If results bounce around between runs, run multiple trials and report the median and range instead of one lucky sample.
- Note what stays constant (inputs, environment, seed, dataset, and workload).

### 3. Make one isolated change

- Change **only** the thing in the hypothesis.
- Don't bundle unrelated tweaks or cleanups into the same run, or you won't know what caused the difference.

### 4. Record After with the same check

- Run the **exact same** check under the same conditions.
- Never change the test, dataset, or scoring rules between Before and After. If the measurement itself turns out to be broken, stop, mark the run **Inconclusive**, fix the check, and take a fresh **Before**.

### 5. Call the verdict and clean up

Compare Before and After directly and pick one verdict:

- **Worked:** Met the success bar you set up front.
- **Didn't work:** No real difference, moved the wrong way, or fell short of the bar.
- **Inconclusive:** Too noisy, confounded, or the check broke.

If the verdict is **Didn't work** or **Inconclusive**, revert the change unless asked to keep it, and note what the test ruled out.

## Report format

Keep results short and easy to scan:

```markdown
### Experiment: <short name>
- **Hypothesis:** If we <change>, <metric> will <direction/target>.
- **Method:** <exact check, number of trials, what stayed constant>
- **Before:** <raw baseline numbers or observations>
- **After:** <raw post-change numbers or observations>
- **Delta:** <exact difference>
- **Verdict:** Worked | Didn't work | Inconclusive
- **Action:** Kept change | Reverted change (<one-line takeaway or next hypothesis>)
```

When running several experiments in a row, keep a short table so dead ends aren't tested twice:

`| # | Hypothesis | Before | After | Verdict | Action |`
