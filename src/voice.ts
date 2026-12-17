// Deterministic voice checker based on public/agents/voice.md.
// Zero model calls, high-precision rules: em dashes, semicolons, corporate jargon/hype, and unexpanded acronyms.
import { esc } from "./shared";

export type VoiceHit = {
  rule: string;
  match: string;
  index: number;
  end: number;
  tip: string;
};

export type VoiceReport = {
  ok: boolean;
  count: number;
  hits: VoiceHit[];
  highlightedHtml: string;
};

const HYPE_WORDS = [
  "leverage", "leveraging", "synergy", "revolutionary", "game-changer", "game-changing",
  "delve", "tapestry", "seamless", "seamlessly", "robust", "cutting-edge", "best-in-class",
  "empower", "empowering", "paradigm", "holistic", "supercharge", "streamline", "elevate",
  "utilize", "utilizing", "transformative", "world-class", "next-gen", "disruptive", "unlock",
];
const HYPE_RE = new RegExp(`\\b(${HYPE_WORDS.join("|")})\\b`, "gi");

const ACRONYMS = [
  "KPI", "KPIs", "ROI", "GTM", "B2B", "B2C", "SaaS", "ARR", "MRR",
  "CTA", "SEO", "OKR", "OKRs", "MVP", "PMF", "SLA", "E2E", "ICP", "PLG", "TAM",
];
const ACRONYM_RE = new RegExp(`\\b(${ACRONYMS.join("|")})\\b`, "g");

const RULES: { rule: string; re: RegExp; tip: string }[] = [
  { rule: "em-dash", re: /—|--/g, tip: "No em dashes. Use a comma, colon, parentheses, or a new sentence." },
  { rule: "semicolon", re: /;/g, tip: "No semicolons. Split into two plain sentences." },
  { rule: "jargon-or-hype", re: HYPE_RE, tip: "Skip corporate jargon and hype. Say what actually changed." },
  { rule: "acronym", re: ACRONYM_RE, tip: "Spell out acronyms in plain words." },
];

// Mask fenced code blocks, inline code, and URLs with spaces of equal length so indices stay exact.
function maskCodeAndUrls(text: string): string {
  return text.replace(/```[\s\S]*?```|`[^`\n]+`|https?:\/\/\S+/g, (m) => " ".repeat(m.length));
}

export function checkVoice(input: string): VoiceReport {
  const text = input.slice(0, 20_000);
  const masked = maskCodeAndUrls(text);
  const rawHits: VoiceHit[] = [];

  for (const { rule, re, tip } of RULES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      rawHits.push({ rule, match: text.slice(m.index, m.index + m[0].length), index: m.index, end: m.index + m[0].length, tip });
      if (rawHits.length >= 200) break;
    }
  }

  rawHits.sort((a, b) => a.index - b.index || b.end - a.end);
  const hits: VoiceHit[] = [];
  let cursor = 0;
  for (const h of rawHits) {
    if (h.index < cursor) continue;
    hits.push(h);
    cursor = h.end;
  }

  let out = "";
  let pos = 0;
  for (const h of hits) {
    out += esc(text.slice(pos, h.index));
    out += `<mark title="${esc(`${h.rule}: ${h.tip}`)}">${esc(h.match)}</mark>`;
    pos = h.end;
  }
  out += esc(text.slice(pos));

  return { ok: hits.length === 0, count: hits.length, hits, highlightedHtml: out };
}

export function voiceScratchpadHtml(sample = ""): string {
  return `<details class="voice-box"><summary>Try the voice checker</summary>
<form method="post" action="/voice/check" class="voice-form">
  <label class="visually-hidden" for="voice-input">Text to check</label>
  <textarea id="voice-input" name="text" rows="5" placeholder="Paste a draft here to check for em dashes, semicolons, acronyms, and hype...">${esc(sample)}</textarea>
  <button type="submit">Check voice</button>
</form></details>`;
}
