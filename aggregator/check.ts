// Validates session cards and blocks anything that looks personal.
// Usage: bun aggregator/check.ts <cards_dir>   (exit 1 on any problem)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import schema from "./card.schema.json";
import { scanCard } from "./privacy";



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
  const problems = [...validate(card), ...scanCard(card)];
  if (problems.length) { bad++; console.log(`${f}:\n  ${problems.join("\n  ")}`); }
}
console.log(`${n} cards checked, ${bad} with problems`);
process.exit(bad ? 1 : 0);
