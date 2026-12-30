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

## Labels

Every label on a note is a link. A domain label leads to its folder. Every other label leads to `/labels/<facet>/<value>/`, a page that lists the notes carrying it. `bun run index` builds those pages for the labels in use, plus `/labels/` and one page per facet.

## Pages

Plain HTML and CSS with no framework. `bun run index` writes the homepage, the folder pages, and the label pages from the files. The homepage is a timeline, and the files and search open in a dialog from the icon in the header. Folders are native `<details>` rows. Created and Updated come from each file's `date` and `updated` front matter, and a folder's from its oldest and newest file. Hovering a link prerenders the page behind it (speculation rules), and pages cross-fade with view transitions.

## Curiosity

`/curiosity/` is a built copy of the Curiosity lessons, as plain files in `public/curiosity/`. Don't edit it here. In a checkout of `nvsd/curiosity`, run `bun run site`, and replace the folder with what it puts in `dist/site`. It has no server: what a visitor has finished stays in their browser.

## Visits

The timeline has one line per project, listed under `lanes` in `site.md`. The Worker draws it into the homepage (`src/timeline.ts`) from three places: the session cards on `/build-log`, the newest commits of each line's public `repo`, and the pictures in `public/timeline/`. `client/timeline.ts` draws it again from `/api/timeline` when you filter it or ask for more. Each picture entry is a Markdown file with a title, a project, a time, and one or two images, and the `show-work` skill explains how to make one.

A note counts a visit once someone actually sees it: the page sends one beacon to `/visit`, and a page prerendered on hover waits until it's shown. The Worker keeps one number per file in a SQLite-backed Durable Object (`Visits` in `src/worker.ts`), with no cookies and nothing about the visitor. Pages are served with empty `data-visits` cells, and the Worker fills them in as the page streams out. A folder's count is the sum of its files.

## Agents, WebMCP, and MCP servers

Pages load one script, built from `client/site.ts` by `bun run index`. It counts visits and, in browsers with WebMCP, registers read-only tools for the browser's agent: `list_files`, `read_file`, and `get_stats`.

Two MCP servers are included:

- **Public remote MCP (`https://zack.md/mcp`):** Streamable HTTP (JSON-RPC 2.0), read-only access to public site data (`list_files`, `read_file`, `search_files`, `get_stats`, `get_visits`, `list_work`, plus `zack://` resources).
- **Local authenticated MCP (`bun run mcp` / `mcp/server.ts`):** Stdio MCP server with full access to `zack.md` Durable Object SQL (`Stats`, `Visits`), `WORK` KV, `worklog` card review, local `gh` and `cf` CLIs, and local repositories under `~/Projects`. Reads `STATS_INGEST_SECRET` from the environment or `~/.config/zack-md/mcp.env`.
