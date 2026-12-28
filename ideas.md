# Ideas

## Push-based development with an agent merge queue

Here's the outcome I want:

- Code is pushed to checkouts instead of pulled.
- There are no pull requests.
- Automated checks are forced to run locally before code can be submitted.
- An untampered record of those checks, along with proof that the feature, bug fix, or change works, is uploaded with the merge commit.
- The merge commit goes into a shadow main branch that acts as a merge queue.
- A merge agent merges queued commits into main using whatever context it needs.
- If a merge fails, the commit gets pulled out and flagged as an issue.
