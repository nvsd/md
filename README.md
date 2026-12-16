# md

Cloudflare Worker serving https://zack.md

```
bun install
bun run deploy  # cf deploy
```

## Commit stats

`public/stats.json` holds lifetime commit and pull request totals, and the script writes a one-line summary under the name on the homepage. The Commit stats workflow recounts them every Monday with the `STATS_TOKEN` secret, a classic GitHub token with the `repo` and `read:org` scopes. To count by hand, run `GITHUB_TOKEN=... bun run stats`. Only totals are written, never project names or titles.

## Agents and WebMCP

Pages load one script, built from `client/site.ts` by `bun run index`. It renders the folders with ui-sdk's tree and, in browsers with WebMCP, registers tools for the browser's agent: ui-sdk's `snapshot`, `act`, and `query`, plus `list_files`, `read_file`, and `get_stats`, all read-only.
