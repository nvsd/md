# md

Cloudflare Worker serving https://zack.md

```
bun install
bun run deploy  # cf deploy
```

## Commit stats

`public/stats.md` and `public/stats.json` hold lifetime commit totals. The Commit stats workflow recounts them every Monday with the `STATS_TOKEN` secret, a classic GitHub token with the `repo` and `read:org` scopes. To count by hand, run `GITHUB_TOKEN=... bun run stats`. Only totals and public pull request titles are written here, never private project names. Private pull request titles go to the worklog repository and wait for approval on /review before they appear on /prs.
