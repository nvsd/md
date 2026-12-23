// Written by `bun run index`: what every page links, so the Worker's pages match the built ones.
import type { SiteConfig } from "./shared";
export const SCRIPT = "/js/site.3726be6fcb.js";
export const STYLE = "/css/style.9fce6b5dda.css";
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
      "url": "https://github.com/builtbyfriends/doomed"
    },
    {
      "name": "Vein",
      "url": "https://github.com/builtbyfriends/vein"
    }
  ],
  "hasVoice": true,
  "hasStats": true
};
