// Validates session cards and blocks anything that looks personal.
// Usage: bun aggregator/check.ts <cards_dir>   (exit 1 on any problem)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import schema from "./card.schema.json";

const BLOCK: [string, RegExp][] = [
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ["phone", /\+?\d[\d\s().-]{8,}\d/],
  ["secret-like", /\b(sk|pk|ghp|gho|xox[bp]|AKIA)[-_A-Za-z0-9]{10,}/],
  ["long token", /\b[A-Za-z0-9_-]{32,}\b/],
  ["SECRET_NAME", /\b[A-Z][A-Z0-9]*_(KEY|SECRET|TOKEN|PASSWORD|CODE)\b/],
  ["home path", /(\/Users\/|\/home\/|~\/)\S+/],
  ["url", /https?:\/\/\S+/],
  ["commit sha", /\b[0-9a-f]{7,40}\b/],
  ["PR/issue ref", /(#\d{2,}|\bPR\s*\d+|\b[A-Z]{2,5}-\d+\b)/],
  ["money", /[$€£]\s?\d/],
  ["ip", /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ["session id", /session_[A-Za-z0-9]+/],
];

type Prop = { type?: string; enum?: string[]; pattern?: string; maxLength?: number; maxItems?: number; items?: Prop };

function validate(card: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const props = schema.properties as Record<string, Prop>;
  for (const k of schema.required) if (!(k in card)) errs.push(`missing ${k}`);
  for (const [k, v] of Object.entries(card)) {
    const p = props[k];
    if (!p) { errs.push(`unknown field ${k}`); continue; }
    const check = (val: unknown, rule: Prop, where: string) => {
      if (rule.enum && !rule.enum.includes(val as string)) errs.push(`${where} not one of ${rule.enum.join("|")}`);
      if (rule.type === "string" || rule.pattern || rule.maxLength) {
        if (typeof val !== "string") return errs.push(`${where} not a string`);
        if (rule.pattern && !new RegExp(rule.pattern).test(val)) errs.push(`${where} bad format`);
        if (rule.maxLength && val.length > rule.maxLength) errs.push(`${where} longer than ${rule.maxLength}`);
      }
    };
    if (p.type === "array") {
      if (!Array.isArray(v)) { errs.push(`${k} not an array`); continue; }
      if (p.maxItems && v.length > p.maxItems) errs.push(`${k} has more than ${p.maxItems} items`);
      v.forEach((x, i) => check(x, p.items!, `${k}[${i}]`));
    } else check(v, p, k);
  }
  return errs;
}

function scan(card: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const [k, v] of Object.entries(card)) {
    if (k === "id" || k === "date" || k === "updated") continue;
    for (const s of Array.isArray(v) ? v : [v]) {
      if (typeof s !== "string") continue;
      for (const [name, re] of BLOCK) {
        const m = s.match(re);
        if (m) hits.push(`${k}: ${name} ("${m[0].slice(0, 40)}")`);
      }
    }
  }
  return hits;
}

function* files(dir: string): Generator<string> {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (p.endsWith(".json")) yield p;
  }
}

const dir = process.argv[2];
if (!dir) { console.error("usage: bun aggregator/check.ts <cards_dir>"); process.exit(2); }

let bad = 0, n = 0;
for (const f of files(dir)) {
  n++;
  let card: Record<string, unknown>;
  try { card = JSON.parse(readFileSync(f, "utf8")); } catch { console.log(`${f}: invalid JSON`); bad++; continue; }
  const problems = [...validate(card), ...scan(card)];
  if (problems.length) { bad++; console.log(`${f}:\n  ${problems.join("\n  ")}`); }
}
console.log(`${n} cards checked, ${bad} with problems`);
process.exit(bad ? 1 : 0);
