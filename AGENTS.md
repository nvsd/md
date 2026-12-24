# Agents

- What the user uploads or talks about isn't only for this site. Write it so it works anywhere.
- Leave out specifics like names, sites, repositories, and file paths unless the content can't work without them.
- Write in the voice set out in `public/agents/voice.md`.
- Keep personal information off the site. A name, a LinkedIn profile, and an X account are the only exceptions.
- Pages are plain HTML and CSS, built by `bun run index`, with no UI framework. `client/site.ts` is the only script: it counts visits, registers the WebMCP tools, shows a note's summary on hover, remembers open folders, lets `Esc` step back up a level, morphs titles on navigation, opens the files and search dialog, and powers the homepage timeline and the `/review` swipe deck. Run `bun run index` after any change to a page, the script, or a file.
