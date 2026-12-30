// Written by `bun run index`: what every page links, so the Worker's pages match the built ones.
import type { SiteConfig } from "./shared";
import type { Shot } from "./timeline";
export const SCRIPT = "/js/site.b036585dd7.js";
export const STYLE = "/css/style.ea82e425af.css";
export const SITE: SiteConfig = {
  "name": "Zack Novosad",
  "host": "zack.md",
  "origin": "https://zack.md",
  "description": "Zack Novosad's personal site.",
  "links": [
    {
      "label": "X",
      "url": "https://x.com/zcknvsd"
    },
    {
      "label": "LinkedIn",
      "url": "https://www.linkedin.com/in/zack-novosad/"
    }
  ],
  "building": [
    {
      "name": "ManyAve",
      "url": "https://manyave.com"
    },
    {
      "name": "BuildWithFriends",
      "url": "https://buildwithfriends.dev"
    },
    {
      "name": "Doomed",
      "url": "https://zack.md/build-log?project=Doomed"
    },
    {
      "name": "Vein",
      "url": "https://zack.md/build-log?project=Vein"
    },
    {
      "name": "Curiosity",
      "url": "https://zack.md/curiosity/"
    }
  ],
  "lanes": [
    {
      "name": "Doomed",
      "color": "#e8502e",
      "ledger": [
        "6f7b7b376b52c90f"
      ]
    },
    {
      "name": "BuildWithFriends",
      "color": "oklch(0.549 0.228 294.32)",
      "ledger": [
        "9155fe6dac04636b",
        "feb9923a2f8a98e2"
      ]
    },
    {
      "name": "Vein",
      "color": "#b91c1c",
      "ledger": [
        "d0208eb3b8105c52"
      ]
    },
    {
      "name": "Shhh",
      "color": "oklch(0.6 0.13 235)",
      "repo": "nvsd/shhh",
      "ledger": [
        "9d4fd09e74cfa3f6"
      ]
    },
    {
      "name": "ManyAve",
      "color": "#6545a0",
      "ledger": [
        "ad6c365421924efd"
      ]
    },
    {
      "name": "zack.md",
      "color": "var(--fg)",
      "repo": "nvsd/md",
      "ledger": [
        "b4d09e7038a67ce5"
      ]
    }
  ],
  "hasVoice": true,
  "hasStats": true
};
export const SHOTS: Shot[] = [
  {
    "title": "The homepage as a file list",
    "project": "zack.md",
    "at": "2026-12-17T09:19:00.000Z",
    "images": [
      {
        "src": "/img/timeline/file-list.00fe0429.webp",
        "width": 1280,
        "height": 800,
        "alt": "Folders and files in one striped table with dates and visits"
      }
    ]
  },
  {
    "title": "The Shhh inbox and quick reply",
    "project": "Shhh",
    "at": "2026-12-18T22:27:02.000Z",
    "images": [
      {
        "src": "/img/timeline/shhh-window-light.1a48ae5b.webp",
        "dark": "/img/timeline/shhh-window-dark.45d17c0d.webp",
        "width": 1280,
        "height": 800,
        "alt": "One inbox for messages, mail, and calls, with sample conversations"
      },
      {
        "src": "/img/timeline/shhh-reply.7fab989e.webp",
        "width": 1280,
        "height": 800,
        "alt": "A small reply bar over a message, with a command that drafts the reply"
      }
    ]
  },
  {
    "title": "Charts for the build log and metadata pages",
    "project": "zack.md",
    "at": "2026-12-21T04:34:00.000Z",
    "images": [
      {
        "src": "/img/timeline/metadata-charts.b32530a1.webp",
        "width": 1280,
        "height": 800,
        "alt": "Weekly commits, pull requests, and lines added and removed as small charts"
      },
      {
        "src": "/img/timeline/build-log-bars.190e7070.webp",
        "width": 1280,
        "height": 800,
        "alt": "Narrow bar charts of projects, skills, languages, libraries, tools, and models"
      }
    ]
  },
  {
    "title": "Dues and website screens for ManyAve",
    "project": "ManyAve",
    "at": "2026-12-21T14:18:45.000Z",
    "images": [
      {
        "src": "/img/timeline/manyave-dues-light.c24d11fc.webp",
        "dark": "/img/timeline/manyave-dues-dark.6e679417.webp",
        "width": 1280,
        "height": 800,
        "alt": "A sample association’s dues by street, with who has paid"
      },
      {
        "src": "/img/timeline/manyave-website-light.9240db90.webp",
        "dark": "/img/timeline/manyave-website-dark.2025c334.webp",
        "width": 1280,
        "height": 800,
        "alt": "The website editor with a sample neighborhood’s homepage"
      }
    ]
  },
  {
    "title": "Live updates and benchmarks for Doomed",
    "project": "Doomed",
    "at": "2026-12-23T07:55:15.000Z",
    "images": [
      {
        "src": "/img/timeline/doomed-shop.6ce08ba1.webp",
        "width": 1280,
        "height": 800,
        "alt": "A shop app after nine live updates in the same window, without a relaunch"
      },
      {
        "src": "/img/timeline/doomed-bench-light.d6178a78.webp",
        "dark": "/img/timeline/doomed-bench-dark.61eb4577.webp",
        "width": 1280,
        "height": 800,
        "alt": "Charts of Doomed next to six other desktop frameworks"
      }
    ]
  },
  {
    "title": "A black metal logo for Doomed",
    "project": "Doomed",
    "at": "2026-12-24T00:54:56.000Z",
    "images": [
      {
        "src": "/img/timeline/doomed-logo.954b6768.webp",
        "width": 1280,
        "height": 800,
        "alt": "Doomed in white black metal lettering with horns and bat wings on black"
      },
      {
        "src": "/img/timeline/doomed-ink.7d4cdead.webp",
        "width": 1280,
        "height": 800,
        "alt": "The Doomed logo in hand-drawn ink with rings spreading behind it"
      }
    ]
  },
  {
    "title": "The homepage as a timeline",
    "project": "zack.md",
    "at": "2026-12-24T07:28:00.000Z",
    "images": [
      {
        "src": "/img/timeline/timeline-light.7f9b31d0.webp",
        "dark": "/img/timeline/timeline-dark.7a38f8ed.webp",
        "width": 1280,
        "height": 800,
        "alt": "One colored line per project, with branches to sessions, commits, and pictures"
      },
      {
        "src": "/img/timeline/files-dialog-light.a8672349.webp",
        "dark": "/img/timeline/files-dialog-dark.59c9e99b.webp",
        "width": 1280,
        "height": 800,
        "alt": "Search and every file in one dialog over the timeline"
      }
    ]
  }
];
