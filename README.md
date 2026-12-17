# md

Cloudflare Worker serving https://zack.md

```
bun install
bun run deploy  # cf deploy
```

## Commit stats

`public/stats.json` holds lifetime commit and pull request totals, and `bun run index` puts them in the header on every page. Until they've been counted the header has no stats line. The Commit stats workflow recounts them every Monday with the `STATS_TOKEN` secret, a classic GitHub token with the `repo` and `read:org` scopes. To count by hand, run `GITHUB_TOKEN=... bun run stats`. Only totals are written, never project names or titles.

## Labels

Every label on a note is a link. A domain label leads to its folder. Every other label leads to `/labels/<facet>/<value>/`, a page that lists the notes carrying it. `bun run index` builds those pages for the labels in use, plus `/labels/` and one page per facet.

## Pages

Plain HTML and CSS with no framework. `bun run index` writes the homepage, the folder pages, and the label pages from the files. Folders are native `<details>` rows. Created and Updated come from each file's `date` and `updated` front matter, and a folder's from its oldest and newest file. Hovering a link prerenders the page behind it (speculation rules), and pages cross-fade with view transitions.

## Visits

A note counts a visit once someone actually sees it: the page sends one beacon to `/visit`, and a page prerendered on hover waits until it's shown. The Worker keeps one number per file in a SQLite-backed Durable Object (`Visits` in `src/worker.ts`), with no cookies and nothing about the visitor. Pages are served with empty `data-visits` cells, and the Worker fills them in as the page streams out. A folder's count is the sum of its files.

## Agents and WebMCP

Pages load one script, built from `client/site.ts` by `bun run index`. It counts visits and, in browsers with WebMCP, registers read-only tools for the browser's agent: `list_files`, `read_file`, and `get_stats`.
