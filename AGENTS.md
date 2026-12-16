# Agents

- What the user uploads or talks about isn't only for this site. Write it so it works anywhere.
- Leave out specifics like names, sites, repositories, and file paths unless the content can't work without them.
- Write in the voice set out in `public/agents/voice.md`.
- Keep personal information off the site. A name, a LinkedIn profile, and an X account are the only exceptions.
- Before changing anything interactive, read `node_modules/@ui-sdk/web/docs/llms.txt`. The pages use ui-sdk web components, and `client/site.ts` registers the WebMCP tools. Run `bun run index` after any change to it.
