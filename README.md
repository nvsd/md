# md

Cloudflare Worker serving https://zack.md

```
bun install
bun run deploy  # cf deploy
```

## Commit stats

Lifetime commit, pull request, and noise-filtered line-count records live in a SQLite-backed Durable Object (`Stats` in `src/stats.ts`), keyed by PR ID and commit SHA so history is never lost if a repository is deleted or rewritten. `scripts/commit-stats.mjs` backfills once via GitHub GraphQL (counting pre-squash PR commits plus direct default-branch commits, excluding lockfiles and generated files), stores a cursor, and syncs only deltas on each daily run before writing the aggregated totals to `public/stats.json` for `bun run index`.

- Required secrets: `STATS_TOKEN` (GitHub token with `repo`, `read:org`, `read:user`, `user:email`) in GitHub Actions, and `STATS_INGEST_SECRET` in both the Worker and GitHub Actions.
- Optional live webhooks: set `GITHUB_WEBHOOK_SECRET` on the Worker and point a GitHub App webhook (`pull_request`, `push`) at `https://zack.md/api/stats/webhook`.
- Run a manual backfill: `GITHUB_TOKEN=... STATS_INGEST_SECRET=... bun run stats:backfill`.
- Only hashed repo IDs, timestamps, language names, and numeric totals are stored; repo names and titles never enter the ledger or logs.

## Pages

Visitors get two pages: the homepage, which is a timeline, and `/build-log`. Nothing on either links to anything else on the site. Plain HTML and CSS with no framework. Hovering a link prerenders the page behind it (speculation rules), and pages cross-fade with view transitions.

The timeline has one line per project, listed under `lanes` in `site.md`. `bun run index` writes the homepage with an empty timeline, and the Worker draws it in (`src/timeline.ts`) from three places: the session cards on `/build-log`, the newest commits of each line's public `repo`, and the pictures in `public/timeline/`. `client/timeline.ts` draws it again from `/api/timeline` when you filter it or ask for more. Each picture entry is a Markdown file with a title, a project, a time, and one or two images, and the `show-work` skill explains how to make one.

## Hosted for agents

The skills in `public/skills/` and the rules in `public/agents/` stay at their own addresses as raw Markdown, and no page links to them. Agents find the skills through `/.well-known/agent-skills/index.json` and `/.well-known/skills/index.json`, and can list, read, and search everything through `/mcp`. `/agents/bundle.md` is every rule in one file. A `.md` file added to another folder under `public/` is hosted the same way.

The Worker keeps one read count per file in a SQLite-backed Durable Object (`Visits` in `src/worker.ts`), with nothing about the reader. `/api/visits` returns the counts.

## Agents, WebMCP, and MCP servers

Pages load one script, built from `client/site.ts` by `bun run index`. It loads the timeline and the `/review` deck where they're needed and, in browsers with WebMCP, registers read-only tools for the browser's agent: `list_files`, `read_file`, `get_stats`, and `get_visits`.

Two MCP servers are included:

- **Public remote MCP (`https://zack.md/mcp`):** Streamable HTTP (JSON-RPC 2.0), read-only access to public site data (`list_files`, `read_file`, `search_files`, `get_stats`, `get_visits`, `list_work`, plus `zack://` resources).
- **Local authenticated MCP (`bun run mcp` / `mcp/server.ts`):** Stdio MCP server with full access to `zack.md` Durable Object SQL (`Stats`, `Visits`), `WORK` KV, `worklog` card review, local `gh` and `cf` CLIs, and local repositories under `~/Projects`. Reads `STATS_INGEST_SECRET` from the environment or `~/.config/zack-md/mcp.env`.
