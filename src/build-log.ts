// What /build-log shows for each project, and the names its charts use.
import type { Picture } from "./timeline";

/** How a project looks. `label` says what it is, in a few words. */
type Look = Picture & { label: string };
/** Only what is listed here appears on /build-log. `now` is the newest look, as a picture or a film of that project alone. `feature` is a second one, such as a film of one part of it, shown under that. */
type ProjectPage = { name: string; about: string; now?: Look | Film; feature?: Look | Film };

const img = (src: string, width: number, height: number, alt: string, label: string, dark?: string): Look =>
  ({ src: `/img/${src}`, ...(dark ? { dark: `/img/${dark}` } : {}), width, height, alt, label });

/** A silent film, 1920 wide and 1080 tall unless `height` says otherwise, with a picture to show until it plays. `about` says what it shows, when the label isn't enough. */
type Film = { src: string; poster: string; height?: number; alt: string; label: string; about?: string };

export const PROJECTS: ProjectPage[] = [
  {
    name: "BuildWithFriends",
    about: "A shared place for friends and AI agents to plan, build, and talk.",
    now: {
      src: "/film/buildwithfriends.e0a3247b.mp4", poster: "/img/build-log/buildwithfriends-film.a3db2744.webp", label: "Issues in the Mac app",
      alt: "Typing a new issue, dragging cards across a board, then finishing an issue, with sample data",
    },
    feature: {
      src: "/film/sync-explorer.7bdb3e89.mp4", poster: "/img/build-log/sync-explorer-film.d417b20c.webp", height: 1160, label: "Sync Explorer",
      about: "Shows what the desktop app is syncing, live. Take it offline, watch messages wait, then see them go out. You can search the local database, but not change it. It’s only in development builds.",
      alt: "Taking the app offline, writing a message that waits, going back online to send it, then searching the local database, with sample data",
    },
  },
  { name: "Vein", about: "Checks and merges code from many AI agents at once." },
  {
    name: "Doomed",
    about: "A framework for native Mac apps that update without restarting.",
    now: {
      src: "/film/doomed.03545d32.mp4", poster: "/img/build-log/doomed-film.3c244059.webp", label: "A person and an agent in one window",
      alt: "A person and an AI agent each move their own pointer, fix an animation, and drag cards at the same time",
    },
  },
  {
    name: "ManyAve",
    about: "Dues, mail, and records for neighborhood associations.",
    now: img("timeline/manyave-dues-light.c24d11fc.webp", 1280, 800, "A sample association’s dues by street, with who has paid", "Dues", "timeline/manyave-dues-dark.6e679417.webp"),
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
  },
  { name: "Geyser", about: "Streams games from a Windows computer to a Mac." },
  {
    name: "Curiosity",
    about: "Turns a book or topic into narrated lessons. Inspired by my experience with effect.institute and the impact it’s had on my ability to learn.",
    now: img("build-log/institute-player.6d99fa32.webp", 1280, 875, "A lesson with an animated diagram and a caption under it", "The lesson player"),
  },
  {
    name: "Munacra",
    about: "A game about waking up in a crashed, overgrown ship and getting it running again.",
    now: img("build-log/munacra-ship.e87104c8.webp", 1280, 820, "A dark, rusted ship with its front walls cut away, a vine-covered reactor, and a glowing blue stasis pod, in the rain", "The ship as you find it"),
    feature: img("build-log/munacra-underway.7631b4d6.webp", 1280, 820, "The same ship with its reactor lit orange, its lamps on, and someone standing at the controls", "With the reactor running"),
  },
  {
    name: "Open Games",
    about: "A game store and launcher that takes no cut.",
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
// Sessions still call Curiosity by its first name.
const renamed = (_key: string, value: unknown) => (typeof value === "string" ? value.replace(/\bInstitute\b/g, "Curiosity") : value);
/** A session with every project under the name it has now. */
export const withCurrentNames = <T>(card: T): T => JSON.parse(JSON.stringify(card, renamed)) as T;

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
