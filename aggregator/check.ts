// Validates session cards and blocks anything that looks personal.
// Usage: bun aggregator/check.ts <cards_dir>   (exit 1 on any problem)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import schema from "./card.schema.json";
import skillsTaxonomy from "./skills.json";
import { scanCard } from "./privacy";

const ALLOWED_SKILLS = new Set(skillsTaxonomy.categories.flatMap((c) => c.skills));



type Prop = {
  type?: string;
  enum?: string[];
  pattern?: string;
  maxLength?: number;
  maxItems?: number;
  minimum?: number;
  items?: Prop;
  required?: string[];
  properties?: Record<string, Prop>;
  additionalProperties?: boolean;
};

function validateValue(val: unknown, rule: Prop, where: string, errs: string[]) {
  if (rule.type === "object") {
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      errs.push(`${where} not an object`);
      return;
    }
    const obj = val as Record<string, unknown>;
    const props = rule.properties ?? {};
    for (const k of rule.required ?? []) {
      if (!(k in obj)) errs.push(`missing ${where ? `${where}.` : ""}${k}`);
    }
    for (const [k, v] of Object.entries(obj)) {
      const p = props[k];
      const next = where ? `${where}.${k}` : k;
      if (!p) {
        if (rule.additionalProperties === false) errs.push(`unknown field ${next}`);
        continue;
      }
      validateValue(v, p, next, errs);
    }
    return;
  }
  if (rule.type === "array") {
    if (!Array.isArray(val)) { errs.push(`${where} not an array`); return; }
    if (rule.maxItems && val.length > rule.maxItems) errs.push(`${where} has more than ${rule.maxItems} items`);
    val.forEach((x, i) => validateValue(x, rule.items!, `${where}[${i}]`, errs));
    return;
  }
  if (rule.type === "integer") {
    if (typeof val !== "number" || !Number.isInteger(val)) { errs.push(`${where} not an integer`); return; }
    if (rule.minimum !== undefined && val < rule.minimum) errs.push(`${where} less than ${rule.minimum}`);
    return;
  }
  if (rule.enum && !rule.enum.includes(val as string)) errs.push(`${where} not one of ${rule.enum.join("|")}`);
  if (rule.type === "string" || rule.pattern || rule.maxLength) {
    if (typeof val !== "string") { errs.push(`${where} not a string`); return; }
    if (rule.pattern && !new RegExp(rule.pattern).test(val)) errs.push(`${where} bad format`);
    if (rule.maxLength && val.length > rule.maxLength) errs.push(`${where} longer than ${rule.maxLength}`);
  }
}

function validate(card: Record<string, unknown>): string[] {
  const errs: string[] = [];
  validateValue(card, schema as Prop, "", errs);
  if (Array.isArray(card.skills)) {
    card.skills.forEach((s, i) => {
      if (typeof s === "string" && !ALLOWED_SKILLS.has(s)) {
        errs.push(`skills[${i}] "${s}" is not in aggregator/skills.json`);
      }
    });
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

const normTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const seenId = new Map<string, string>();
const seenStart = new Map<string, string>();
const seenTitle = new Map<string, string>();

let bad = 0, n = 0;
for (const f of files(dir)) {
  n++;
  let card: Record<string, unknown>;
  try { card = JSON.parse(readFileSync(f, "utf8")); } catch { console.log(`${f}: invalid JSON`); bad++; continue; }
  const problems = [...validate(card), ...scanCard(card)];

  if (typeof card.id === "string") {
    const prev = seenId.get(card.id);
    if (prev) problems.push(`duplicate id "${card.id}" (already in ${prev})`);
    else seenId.set(card.id, f);
  }

  const src = card.source as Record<string, unknown> | undefined;
  if (src && typeof src.app === "string" && typeof src.started_at === "string" && typeof src.ended_at === "string") {
    const key = `${src.app}|${src.started_at}|${src.ended_at}`;
    const prev = seenStart.get(key);
    if (prev) problems.push(`duplicate session window ${key} (already in ${prev})`);
    else seenStart.set(key, f);
  }

  if (typeof card.date === "string" && typeof card.title === "string") {
    const key = `${card.date}|${normTitle(card.title)}`;
    const prev = seenTitle.get(key);
    if (prev) problems.push(`duplicate title on ${card.date} (already in ${prev})`);
    else seenTitle.set(key, f);
  }

  if (problems.length) { bad++; console.log(`${f}:\n  ${problems.join("\n  ")}`); }
}
console.log(`${n} cards checked, ${bad} with problems`);
process.exit(bad ? 1 : 0);
