// What /build-log shows for each project, and the names its charts use.
import type { Picture } from "./timeline";

/** How a project looks. `label` says what it is, in a few words. */
type Look = Picture & { label: string; about?: string };
/** Only what is listed here appears on /build-log. `now` is the newest look, as a picture or a film of that project alone. `also` is shown under that, and `more` waits behind a "show more". */
export type View = Look | Film | Gallery;
type ProjectPage = { name: string; about: string; now?: View; also?: View[]; more?: View[] };

const img = (src: string, width: number, height: number, alt: string, label: string, dark?: string): Look =>
  ({ src: `/img/${src}`, ...(dark ? { dark: `/img/${dark}` } : {}), width, height, alt, label });

/** Several pictures under one label, two to a row. */
type Gallery = { pictures: Look[]; label: string; about?: string };

/** A silent film, or one with `sound` that waits to be pressed, 1920 wide and 1080 tall unless `width` and `height` say otherwise, with a picture to show until it plays. `about` says what it shows, when the label isn't enough. */
type Film = { src: string; poster: string; width?: number; height?: number; sound?: boolean; alt: string; label: string; about?: string };

const colony = (src: string, label: string, alt: string): Look => img(src, 1440, 1080, alt, label);

export const PROJECTS: ProjectPage[] = [
  {
    name: "BuildWithFriends",
    about: "A shared place for friends and AI agents to plan, build, and talk.",
    now: {
      src: "/film/changes.1bbd2d6f.mp4", poster: "/img/build-log/changes-film.395e2285.webp", label: "Changes",
      about: "Your product’s timeline: before and now side by side, and short films of what your team just shipped. Game picture: 0 A.D. by Wildfire Games, CC BY-SA 3.0, cropped.",
      alt: "The Changes page for a sample game store, with before and now pictures, earlier days, and a short film of what shipped",
    },
    also: [
      {
        src: "/film/glorbs.3cce6a36.mp4", poster: "/img/build-log/glorbs-film.603f6903.webp", width: 1900, height: 900, label: "Flat Glorbs",
        about: "Sixteen characters, each with a shape for what it’s doing or feeling. Artwork only.",
        alt: "A grid of sixteen colorful characters changing shape as they listen, think, work, wait, and sleep",
      },
      {
        label: "Space colony", about: "Five places to live in space, by day and by night. Made with an image model.",
        pictures: [
          colony("build-log/colony-valley-light.85c9cd88.webp", "Valley, day", "Farmland and lakes curving up around the inside of a huge cylinder, by day"),
          colony("build-log/colony-valley-dark.d53e6968.webp", "Valley, night", "Farmland and lakes curving up around the inside of a huge cylinder, at night"),
          colony("build-log/colony-coast-light.9bc094d6.webp", "Coast, day", "Cliffs and a calm sea under an arch of land and sky, by day"),
          colony("build-log/colony-coast-dark.0f88ca16.webp", "Coast, night", "Cliffs and a calm sea under an arch of land and sky, at night"),
          colony("build-log/colony-yard-light.e283da71.webp", "Yard, day", "A shipyard with cranes and cargo, by day"),
          colony("build-log/colony-yard-dark.8499f955.webp", "Yard, night", "A shipyard with cranes and cargo, at night"),
          colony("build-log/colony-orbit-light.56b61791.webp", "Orbit, day", "A ring of farmland curving over a blue planet, by day"),
          colony("build-log/colony-orbit-dark.f622ce57.webp", "Orbit, night", "A ring of farmland curving over a blue planet, at night"),
          colony("build-log/colony-rooftops-light.f5903175.webp", "Rooftops, day", "Rooftop gardens over a city that wraps around the sky, by day"),
          colony("build-log/colony-rooftops-dark.a1d2dda3.webp", "Rooftops, night", "Rooftop gardens over a city that wraps around the sky, at night"),
        ],
      },
    ],
    more: [
      {
        src: "/film/glorb-touch.4102a8ef.mp4", poster: "/img/build-log/glorb-touch-film.faf71ba5.webp", width: 960, height: 540, label: "Glorbs when you touch them",
        alt: "Eight characters reacting to being poked, pulled, stroked, tickled, rushed at, high fived, and left alone",
      },
      {
        src: "/film/profiles.60fd61a0.mp4", poster: "/img/build-log/profiles-film.56c36a3c.webp", height: 1160, label: "Profiles",
        about: "One profile for everywhere, and a different name, picture, or email in any space that needs it.",
        alt: "Choosing a photo, writing a short bio, then using a different name and email in one space, with invented people",
      },
      {
        src: "/film/sign-in.c1dd6398.mp4", poster: "/img/build-log/sign-in-film.4e589002.webp", height: 1160, label: "Sign-in",
        about: "Sign up with a code from your email, name your first project, or join a friend from an invite.",
        alt: "Signing up, signing back in, and joining from an invite beside a city skyline, in dark and then light, with invented people",
      },
      {
        ...img("build-log/logos.f61c4a4e.webp", 1440, 1746, "The short and full name cut out of each of the five space colony pictures, on light and dark", "Logos"),
        about: "Each one is cut from a space colony picture. They’re for marketing, not the app’s icon.",
      },
      {
        src: "/film/buildwithfriends.e0a3247b.mp4", poster: "/img/build-log/buildwithfriends-film.a3db2744.webp", label: "Issues in the Mac app",
        alt: "Typing a new issue, dragging cards across a board, then finishing an issue, with sample data",
      },
      {
        src: "/film/sync-explorer.7bdb3e89.mp4", poster: "/img/build-log/sync-explorer-film.d417b20c.webp", height: 1160, label: "Sync Explorer",
        about: "Shows what the desktop app is syncing, live. Take it offline, watch messages wait, then see them go out. You can search the local database, but not change it. It’s only in development builds.",
        alt: "Taking the app offline, writing a message that waits, going back online to send it, then searching the local database, with sample data",
      },
    ],
  },
  { name: "Vein", about: "Checks and merges code from many AI agents at once." },
  {
    name: "Doomed",
    about: "A framework for native Mac apps that update without restarting.",
    now: {
      src: "/film/doomed-trailer.1d98afe1.mp4", poster: "/img/build-log/doomed-trailer-film.049de5df.webp", sound: true, label: "The Doomed film",
      about: "A minute long, with sound. It has flashing light. Song: “Death Empress”.",
      alt: "Dark silhouettes, mirrored hands, and bare trees in black and white, as the Doomed name grows horns, wings, and roots",
    },
    also: [{
      src: "/film/doomed.03545d32.mp4", poster: "/img/build-log/doomed-film.3c244059.webp", label: "A person and an agent in one window",
      alt: "A person and an AI agent each move their own pointer, fix an animation, and drag cards at the same time",
    }],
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
    also: [img("build-log/munacra-underway.7631b4d6.webp", 1280, 820, "The same ship with its reactor lit orange, its lamps on, and someone standing at the controls", "With the reactor running")],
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
