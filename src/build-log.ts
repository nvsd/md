// What /build-log shows for each project, and the names its charts use.
import type { Picture } from "./timeline";

/** One look a project has had. `label` says what it is, in a few words. */
type Look = Picture & { label: string };
/**
 * Only pictures listed here appear on /build-log. `now` is the current look, and `before` holds the looks that led
 * to it, newest first, so early work never shows up without what it became.
 */
type ProjectPage = { name: string; about: string; now?: Look; before?: Look[] };

const img = (src: string, width: number, height: number, alt: string, label: string, dark?: string): Look =>
  ({ src: `/img/${src}`, ...(dark ? { dark: `/img/${dark}` } : {}), width, height, alt, label });

export const PROJECTS: ProjectPage[] = [
  {
    name: "BuildWithFriends",
    about: "A shared place for friends and AI agents to plan, build, and talk.",
    now: img("build-log/buildwithfriends-mac-light.30f2960b.webp", 1280, 768, "A project chat next to its list of threads, with sample data", "The Mac app", "build-log/buildwithfriends-mac-dark.4611dd51.webp"),
    before: [
      img("build-log/buildwithfriends-web-after.606ac45e.webp", 960, 600, "A dark web app with a sidebar, a chat, and a board of cards", "The web app, redesigned"),
      img("build-log/buildwithfriends-web-before.7ba73c3f.webp", 960, 600, "An older web app with purple buttons and three columns of settings", "The web app before that"),
    ],
  },
  { name: "Vein", about: "Checks and merges code from many AI agents at once." },
  {
    name: "Doomed",
    about: "A framework for native Mac apps that update without restarting.",
    now: img("timeline/doomed-shop.6ce08ba1.webp", 1280, 800, "A shop app after nine live updates in the same window, without a relaunch", "Ten versions in one window"),
  },
  {
    name: "ManyAve",
    about: "Dues, mail, and records for neighborhood associations.",
    now: img("timeline/manyave-dues-light.c24d11fc.webp", 1280, 800, "A sample association’s dues by street, with who has paid", "Dues", "timeline/manyave-dues-dark.6e679417.webp"),
    before: [img("build-log/manyave-dues-before.987db855.webp", 960, 540, "An older dues page with a row of buttons above a short table", "Dues before the redesign")],
  },
  {
    name: "Shhh",
    about: "One Mac inbox for messages, mail, and AI agents.",
    now: img("timeline/shhh-window-light.1a48ae5b.webp", 1280, 800, "One inbox for messages, mail, and calls, with sample conversations", "The inbox", "timeline/shhh-window-dark.45d17c0d.webp"),
  },
  {
    name: "zack.md",
    about: "This site.",
    now: img("timeline/timeline-light.7f9b31d0.webp", 1280, 800, "One colored line per project, with branches to sessions, commits, and pictures", "The homepage as a timeline", "timeline/timeline-dark.7a38f8ed.webp"),
    before: [img("timeline/file-list.00fe0429.webp", 1280, 800, "Folders and files in one striped table with dates and visits", "The homepage as a file list")],
  },
  { name: "Geyser", about: "Streams games from a Windows computer to a Mac." },
  {
    name: "Institute",
    about: "Turns a book or topic into narrated lessons.",
    now: img("build-log/institute-player.6d99fa32.webp", 1280, 875, "A lesson with an animated diagram and a caption under it", "The lesson player"),
    before: [img("build-log/institute-player-before.da314b45.webp", 960, 656, "An older lesson player with more buttons and a faint diagram", "The first player")],
  },
  {
    name: "Open Games",
    about: "A game store and launcher that takes no cut.",
    now: img("build-log/open-games-store.45e725f0.webp", 1280, 800, "A store page with a featured game and a row of others", "The store"),
  },
];

// Cards spell the same thing several ways, and file some things under the wrong list. This settles both.
const SAME: Record<string, string> = {
  bash: "Shell", zsh: "Shell",
  metal: "Metal", "metal shading language": "Metal",
  coreaudio: "Core Audio", corefoundation: "Core Foundation", coregraphics: "Core Graphics",
  opus: "Opus", knip: "Knip", opencode: "OpenCode",
  "model context protocol": "MCP", "mcp typescript sdk": "MCP", "@modelcontextprotocol/sdk": "MCP",
  "drizzle orm": "Drizzle", "stripe sdk": "Stripe", postgresql: "Postgres",
  "durable objects": "Cloudflare Durable Objects", "cf cli": "Cloudflare CLI", "fly.io": "Fly",
  "macos launchd": "launchd", node: "Node.js", "gemini live api": "Gemini Live", "sonora-ffi": "Sonora",
  "@ui-sdk/core": "ui-sdk", "@ui-sdk/react": "ui-sdk", "blacksmith cli": "Blacksmith",
  openssh: "SSH", "@octokit/request": "Octokit", "@octokit/auth-app": "Octokit",
};
type List = "languages" | "libraries" | "tools";
const BELONGS: Record<string, List> = {
  TypeScript: "languages", JavaScript: "languages", Rust: "languages", Swift: "languages", Python: "languages",
  Blood: "languages", Shell: "languages", Metal: "languages", AppleScript: "languages",
  SQLite: "libraries", Playwright: "libraries", Storybook: "libraries", Vite: "libraries", Vitest: "libraries",
  Nx: "libraries", Rune: "libraries", LiveKit: "libraries", "Core Audio": "libraries", Opus: "libraries",
  OpenSSL: "libraries", VideoToolbox: "libraries", "Chromium Embedded Framework": "libraries",
  MCP: "tools", Stripe: "tools", Lob: "tools", Sentry: "tools", PostHog: "tools", OpenCode: "tools",
  "Cloudflare Durable Objects": "tools",
};
// Zack's own projects aren't libraries or tools.
const OWN = new Set(PROJECTS.map((p) => p.name.toLowerCase()));

export const tidyName = (name: string): string => SAME[name.trim().toLowerCase()] ?? name.trim();

export function stackOf(c: Partial<Record<List, string[]>>): Record<List, string[]> {
  const out: Record<List, Set<string>> = { languages: new Set(), libraries: new Set(), tools: new Set() };
  for (const list of ["languages", "libraries", "tools"] as const) {
    for (const raw of c[list] ?? []) {
      const name = tidyName(raw);
      if (!OWN.has(name.toLowerCase())) out[BELONGS[name] ?? list].add(name);
    }
  }
  return { languages: [...out.languages], libraries: [...out.libraries], tools: [...out.tools] };
}
