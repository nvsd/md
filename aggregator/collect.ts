// Reads the AI chat logs on this computer for the nightly scan. Logs are only ever read, never changed.
//
//   bun aggregator/collect.ts pending <worklog>   chats with no card yet, or changed since their card
//   bun aggregator/collect.ts show <pointer>      a short digest of one chat, to write its card from
//   bun aggregator/collect.ts totals <worklog>    updates usage-ledger.json and usage.json
//   bun aggregator/collect.ts github <worklog>    recent work on GitHub that has no card yet
//   bun aggregator/collect.ts mark <worklog> seen <time> <id>...
//   bun aggregator/collect.ts mark <worklog> skip <time> "<reason>" <id>...
//   bun aggregator/collect.ts mark <worklog> github <key>...
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createZstdDecompress } from "node:zlib";

type Json = any; // Log lines come from other people's apps and have no fixed shape.
type App = "Claude Code" | "Antigravity" | "Antigravity CLI" | "Codex" | "OpenCode" | "Cursor";
type Tokens = [input: number, output: number, cacheRead: number, cacheWrite: number];
type Reply = { at: number; tokens: Tokens };
type Turn = { at: number; hash: string; queued: boolean };
type Log = {
  app: App;
  id: string;
  path: string;
  title: string;
  parent: string; // the chat that started this one, for subagents
  side: boolean; // a subagent, so it has no typed turns and isn't a chat of its own
  scripted: boolean; // started by a script, so it's left out of everything
  born: number;
  models: Set<string>;
  remoteIds: Set<string>;
  replies: Map<string, Reply>;
  tools: Map<string, number>;
  turns: Turn[];
};

const HOME = homedir();
const CLAUDE = join(HOME, ".claude/projects");
const CLAUDE_DESKTOP = join(HOME, "Library/Application Support/Claude/claude-code-sessions");
const CODEX = [join(HOME, ".codex"), join(HOME, ".codex-bwf")];
const GEMINI = join(HOME, ".gemini");
const OPENCODE = join(HOME, ".local/share/opencode/opencode.db");
const CURSOR = join(HOME, "Library/Application Support/Cursor/User/globalStorage/state.vscdb");

const MINUTE = 60_000;
const DAY = 86_400_000;

export const cardId = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 12);
const textHash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const iso = (ms: number) => new Date(ms).toISOString();
const chicago = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" });
const tilde = (p: string) => (p.startsWith(HOME) ? `~${p.slice(HOME.length)}` : p);
const untilde = (p: string) => (p.startsWith("~/") ? join(HOME, p.slice(2)) : p);

const newLog = (app: App, id: string, path: string): Log => ({
  app, id, path, title: "", parent: "", side: false, scripted: false, born: 0,
  models: new Set(), remoteIds: new Set(), replies: new Map(), tools: new Map(), turns: [],
});

// ---- Reading files

async function* jsonLines(path: string, wanted: (line: string) => boolean = () => true): AsyncGenerator<Json> {
  const file = createReadStream(path);
  const stream = path.endsWith(".zst") ? file.pipe(createZstdDecompress()) : file;
  const parse = (line: string): Json => {
    if (!line || !wanted(line)) return undefined;
    try { return JSON.parse(line); } catch { return undefined; } // a line still being written
  };
  let held: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
      const part = chunk.subarray(from, at);
      const j = parse((held.length ? Buffer.concat([...held, part]) : part).toString("utf8"));
      held = [];
      from = at + 1;
      if (j) yield j;
    }
    if (from < chunk.length) held.push(Buffer.from(chunk.subarray(from)));
  }
  const last = parse(Buffer.concat(held).toString("utf8"));
  if (last) yield last;
}

function filesUnder(root: string, keep: (path: string) => boolean): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter(keep);
}

// immutable=1 reads the file as it is, without taking a lock from the app that owns it.
const openDb = (path: string) => new Database(`file:${encodeURI(path)}?immutable=1`, { readonly: true });
const hasTable = (db: Database, name: string) => !!db.query("select 1 from sqlite_master where name = ?").get(name);

const textOf = (content: Json): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n") : "";

// ---- What counts as a turn: something a person typed, or a screenshot sent by itself

const MACHINE_TAG = /^<(task-notification|local-command|bash-stdout|bash-stderr|bash-input|ci-monitor-event|relay|coordinator-relay|side-sessions-event|create-pr-command|scheduled-task|teammate-message|cross-session|project\b|agent-message|artifact-content|tool_use_error|user-prompt-submit|session-start|channel|github|fork)/i;

function isTyped(text: string, hasMedia: boolean): boolean {
  let t = text;
  for (let prev = ""; prev !== t;) {
    prev = t;
    t = t.replace(/^\s*<system-reminder>[\s\S]*?<\/system-reminder>/, "");
  }
  t = t.trim();
  if (!t) return hasMedia;
  if (/^(\[Request interrupted|Caveat:|This session is being continued|Warmup$)/.test(t)) return false;
  if (/^<command-name/.test(t)) return false; // built-in commands. Skills start with <command-message>.
  if (/^<wake/.test(t)) return /trust="principal"/.test(t);
  return !MACHINE_TAG.test(t);
}

// ---- Claude Code

type Desktop = { remoteIds: string[]; spawned: boolean };

function desktopSessions(): Map<string, Desktop> {
  const out = new Map<string, Desktop>();
  for (const f of filesUnder(CLAUDE_DESKTOP, (p) => /\/local_[^/]*\.json$/.test(p))) {
    try {
      const j: Json = JSON.parse(readFileSync(f, "utf8"));
      if (j.cliSessionId) out.set(j.cliSessionId, { remoteIds: j.bridgeSessionIds ?? [], spawned: !!j.spawnedFrom });
    } catch { /* a file still being written */ }
  }
  return out;
}

const CLAUDE_TYPES = /^\{"type":"(user|assistant|attachment|bridge-session|custom-title|ai-title)"/;

type ClaudeMessage = { text: string; media: boolean; queued: boolean; human: boolean };

// The message a person or another program sent, or undefined for tool results and app records.
function claudeMessage(j: Json): ClaudeMessage | undefined {
  const queued = j.type === "attachment" && j.attachment?.type === "queued_command";
  if ((j.type !== "user" && !queued) || j.isMeta || j.isCompactSummary || j.isVisibleInTranscriptOnly) return undefined;
  if (queued && (j.attachment.isMeta || (j.attachment.commandMode ?? "prompt") !== "prompt")) return undefined;
  const content = queued ? j.attachment.prompt : j.message?.content;
  const blocks: Json[] = Array.isArray(content) ? content : [];
  if (blocks.some((b) => b.type === "tool_result")) return undefined;
  const human = (queued ? j.attachment.origin : j.origin)?.kind === "human" && j.promptSource !== "system";
  return { text: textOf(content), media: blocks.some((b) => b.type !== "text"), queued, human };
}

async function readClaude(path: string, desktop: Map<string, Desktop>): Promise<Log> {
  const log = newLog("Claude Code", basename(path, ".jsonl"), path);
  const sub = /\/([^/]+)\/subagents\//.exec(path);
  if (sub) { log.side = true; log.parent = sub[1] ?? ""; }
  const app = desktop.get(log.id);
  for (const id of app?.remoteIds ?? []) log.remoteIds.add(id);
  const entrypoints = new Set<string>();
  let first: { at: number; human: boolean } | undefined;
  let aiTitle = "";

  for await (const j of jsonLines(path, (l) => !l.startsWith('{"type":"') || CLAUDE_TYPES.test(l))) {
    if (j.type === "bridge-session") { if (j.bridgeSessionId) log.remoteIds.add(j.bridgeSessionId); continue; }
    if (j.type === "custom-title") { log.title = j.customTitle ?? log.title; continue; }
    if (j.type === "ai-title") { aiTitle = j.aiTitle ?? aiTitle; continue; }
    const at = Date.parse(j.timestamp);
    if (j.type === "assistant") {
      const m = j.message ?? {};
      if (m.model === "<synthetic>") continue;
      if (m.model) log.models.add(m.model);
      const u = m.usage ?? {};
      const now: Tokens = [u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0];
      // One reply is written on several lines, each with the count so far.
      const old = log.replies.get(m.id);
      log.replies.set(m.id, old ? { at: old.at, tokens: now.map((n, i) => Math.max(n, old.tokens[i] ?? 0)) as Tokens } : { at, tokens: now });
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if ((b.type === "tool_use" || b.type === "server_tool_use") && !log.tools.has(b.id)) log.tools.set(b.id, at);
      }
      continue;
    }
    if (j.type === "user") entrypoints.add(j.entrypoint ?? "none");
    const msg = claudeMessage(j);
    if (!msg) continue;
    first ??= { at, human: msg.human };
    if (msg.human && !j.isSidechain && !log.side && isTyped(msg.text, msg.media)) {
      log.turns.push({ at, hash: textHash(msg.text), queued: msg.queued });
    }
  }
  log.title ||= aiTitle;
  log.turns.sort((a, b) => a.at - b.at);
  // A chat that another chat started opens with a brief nobody typed.
  if (app?.spawned && first?.human && log.turns[0]?.at === first.at) log.turns.shift();
  // A queued message is logged again once it's sent.
  const sent = log.turns.filter((t) => !t.queued);
  log.turns = log.turns.filter((t) => !t.queued || !sent.some((s) => s.hash === t.hash && Math.abs(s.at - t.at) < 10 * MINUTE));
  // OpenCode can drive Claude Code. Its own database already has those chats.
  log.scripted = entrypoints.has("opencode") || (entrypoints.size > 0 && [...entrypoints].every((e) => e.startsWith("sdk")));
  return log;
}

// ---- Codex

async function readCodex(path: string, titles: Map<string, string>): Promise<Log> {
  const log = newLog("Codex", "", path);
  const running = new Map<string, Reply>(); // older versions only log running totals
  const items = new Map<string, Turn>();
  const events: Turn[] = [];
  let lastTotal = "";
  let agentStarted = false, exact = false;
  const split = (u: Json): Tokens => {
    const read = u?.cached_input_tokens ?? 0, write = u?.cache_write_input_tokens ?? 0;
    return [(u?.input_tokens ?? 0) - read - write, u?.output_tokens ?? 0, read, write];
  };
  for await (const j of jsonLines(path)) {
    const p = j.payload ?? {}, at = Date.parse(j.timestamp);
    if (p.model) log.models.add(p.model);
    if (j.type === "session_meta") {
      if (log.id) continue; // a fork copies its parent's header after its own
      log.id = p.id ?? basename(path);
      log.parent = p.parent_thread_id ?? p.source?.subagent?.thread_spawn?.parent_thread_id ?? "";
      log.side = !!p.parent_thread_id || typeof p.source === "object";
      log.scripted = !log.side && p.source === "exec";
      agentStarted = p.thread_source === "agent_created_thread";
    } else if (j.type === "token_usage_record") {
      exact = true;
      if (!p.thread_id || p.thread_id === log.id) log.replies.set(p.response_id, { at, tokens: split(p.usage) });
    } else if (p.type === "token_count" && p.info) {
      const total = JSON.stringify(p.info.total_token_usage);
      if (total !== lastTotal) running.set(log.id + total, { at, tokens: split(p.info.last_token_usage) });
      lastTotal = total;
    } else if (j.type === "response_item" && /(function_call|custom_tool_call|local_shell_call|web_search_call|tool_search_call)$/.test(p.type)) {
      const id = p.call_id ?? p.id;
      if (!j.metadata?.inherited_user_message && !log.tools.has(id)) log.tools.set(id, at);
    } else if (p.type === "item_completed" && p.item?.type === "UserMessage") {
      items.set(p.item.id, { at, hash: textHash((p.item.content ?? []).map((b: Json) => b.text ?? "").join("\n")), queued: false });
    } else if (p.type === "user_message") {
      events.push({ at, hash: textHash(p.message ?? ""), queued: false });
    }
  }
  if (!exact) log.replies = running;
  log.title = titles.get(log.id) ?? "";
  log.turns = log.side ? [] : (items.size ? [...items.values()] : events).sort((a, b) => a.at - b.at);
  if (agentStarted) log.turns.shift();
  return log;
}

async function codexTitles(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const index = join(root, "session_index.jsonl");
  if (existsSync(index)) for await (const j of jsonLines(index)) if (j.id) out.set(j.id, j.thread_name ?? "");
  return out;
}

// ---- Antigravity and its CLI

type Summary = { title: string; parent: string; agent: string };

function antigravitySummaries(): Map<string, Summary> {
  const out = new Map<string, Summary>();
  for (const dir of ["antigravity", "antigravity-cli"]) {
    const path = join(GEMINI, dir, "conversation_summaries.db");
    if (!existsSync(path)) continue;
    const db = openDb(path);
    const rows = db.query("select conversation_id id, title, parent_conversation_id parent, agent_name agent from conversation_summaries").all() as (Summary & { id: string })[];
    for (const { id, ...s } of rows) if (!out.has(id)) out.set(id, s);
    db.close();
  }
  return out;
}

const antigravityRequest = (content: string) =>
  (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content)
    .replace(/<(talker_agent_context|voice_instructions)>[\s\S]*?<\/\1>/g, "").trim();

async function readAntigravity(path: string, summaries: Map<string, Summary>): Promise<Log> {
  const id = /\/brain\/([^/]+)\//.exec(path)?.[1] ?? "";
  const log = newLog(path.includes("/antigravity-cli/") ? "Antigravity CLI" : "Antigravity", id, path);
  const summary = summaries.get(id);
  log.title = summary?.title ?? "";
  log.parent = summary?.parent ?? "";
  log.side = !!(summary?.parent || summary?.agent);
  for await (const j of jsonLines(path)) {
    const at = Date.parse(j.created_at), key = `${id}:${j.step_index}`;
    if (j.model) log.models.add(j.model);
    if (j.type === "PLANNER_RESPONSE" || (j.type === "CHECKPOINT" && j.output_tokens)) {
      log.replies.set((j.type === "CHECKPOINT" ? "C" : "") + key, { at, tokens: [j.input_tokens ?? 0, j.output_tokens ?? 0, j.cache_read_tokens ?? 0, 0] });
      for (let n = 0; n < (j.tool_calls?.length ?? 0); n++) log.tools.set(`${key}:${n}`, at);
    } else if (j.type === "USER_INPUT" && j.source === "USER_EXPLICIT" && !log.side) {
      const content = j.content ?? "";
      if (antigravityRequest(content) || j.media?.length) log.turns.push({ at, hash: textHash(content), queued: false });
    }
  }
  return log;
}

// ---- OpenCode and Cursor keep chats in a database

function readOpenCode(): Log[] {
  if (!existsSync(OPENCODE)) return [];
  const db = openDb(OPENCODE);
  const out: Log[] = [];
  const tokens = (t: Json): Tokens => [t?.input ?? 0, (t?.output ?? 0) + (t?.reasoning ?? 0), t?.cache?.read ?? 0, t?.cache?.write ?? 0];
  const start = (s: Json): Log => {
    const log = newLog("OpenCode", s.id, OPENCODE);
    log.title = s.title ?? "";
    log.parent = s.parent_id ?? "";
    log.side = !!s.parent_id;
    out.push(log);
    return log;
  };
  if (hasTable(db, "session_v2")) {
    const messages = db.query("select id, type, time_created at, data from session_message where session_id = ? order by seq");
    const parts = hasTable(db, "session_part")
      ? db.query("select message_id || ':' || ordinal id, time_created at from session_part where session_id = ? and type = 'tool'") : undefined;
    for (const s of db.query("select id, parent_id, title from session_v2").all() as Json[]) {
      const log = start(s);
      for (const m of messages.all(s.id) as Json[]) {
        const d: Json = JSON.parse(m.data);
        if (m.type === "user") {
          if (!log.side && isTyped(d.text ?? "", !!d.files)) log.turns.push({ at: m.at, hash: textHash(d.text ?? ""), queued: false });
        } else if (m.type === "assistant" || (m.type === "compaction" && d.tokens)) {
          const model = d.model?.id ?? d.model?.modelID;
          if (model) log.models.add(model);
          log.replies.set(m.id, { at: m.at, tokens: tokens(d.tokens) });
          (d.content ?? []).forEach((c: Json, n: number) => { if (c.type === "tool") log.tools.set(c.id ?? `${m.id}:${n}`, m.at); });
        }
      }
      for (const p of (parts?.all(s.id) ?? []) as Json[]) log.tools.set(p.id, p.at);
    }
  }
  if (hasTable(db, "session")) {
    const messages = db.query("select id, time_created at, data from message where session_id = ?");
    const parts = db.query("select id, data from part where message_id = ?");
    for (const s of db.query("select id, parent_id, title from session").all() as Json[]) {
      const log = start(s);
      for (const m of messages.all(s.id) as Json[]) {
        const d: Json = JSON.parse(m.data);
        const ps = (parts.all(m.id) as Json[]).map((p) => ({ ...JSON.parse(p.data), partId: p.id }));
        if (d.role === "user") {
          const text = ps.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");
          if (!log.side && isTyped(text, ps.some((p) => p.type === "file"))) log.turns.push({ at: m.at, hash: textHash(text), queued: false });
        } else {
          if (d.modelID) log.models.add(d.modelID);
          log.replies.set(m.id, { at: m.at, tokens: tokens(d.tokens) });
          for (const p of ps) if (p.type === "tool") log.tools.set(p.callID ?? p.partId, m.at);
        }
      }
    }
  }
  db.close();
  return out;
}

// Cursor doesn't record tokens.
function readCursor(): Log[] {
  if (!existsSync(CURSOR)) return [];
  const db = openDb(CURSOR);
  const chats = new Map<string, Log>();
  const rows = db.query("select key, json_extract(value, '$.type') type, json_extract(value, '$.createdAt') at, json_extract(value, '$.toolFormerData') is not null tool from cursorDiskKV where key like 'bubbleId:%'").all() as { key: string; type: number; at: string; tool: number }[];
  for (const row of rows) {
    const [, chat = "", bubble = ""] = row.key.split(":");
    const log = chats.get(chat) ?? newLog("Cursor", chat, CURSOR);
    chats.set(chat, log);
    const at = Date.parse(row.at);
    if (row.type === 1) log.turns.push({ at, hash: bubble, queued: false });
    else if (row.tool) log.tools.set(bubble, at);
    else log.replies.set(bubble, { at, tokens: [0, 0, 0, 0] });
  }
  db.close();
  return [...chats.values()];
}

// ---- Everything, with copies removed

async function readAll(): Promise<Log[]> {
  const jobs: (() => Promise<Log>)[] = [];
  const desktop = desktopSessions();
  for (const f of filesUnder(CLAUDE, (p) => p.endsWith(".jsonl"))) jobs.push(() => readClaude(f, desktop));
  for (const root of CODEX) {
    const titles = await codexTitles(root);
    for (const dir of ["sessions", "archived_sessions"]) {
      for (const f of filesUnder(join(root, dir), (p) => /\.jsonl(\.zst)?$/.test(p))) jobs.push(() => readCodex(f, titles));
    }
  }
  const summaries = antigravitySummaries();
  for (const dir of ["antigravity", "antigravity-cli"]) {
    const brain = join(GEMINI, dir, "brain");
    for (const id of existsSync(brain) ? readdirSync(brain) : []) {
      const f = join(brain, id, ".system_generated/logs/transcript_full.jsonl");
      if (existsSync(f)) jobs.push(() => readAntigravity(f, summaries));
    }
  }
  const logs: Log[] = [];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let job = jobs.pop(); job; job = jobs.pop()) {
      try { logs.push(await job()); } catch (e) { console.error(`skipped a log: ${(e as NodeJS.ErrnoException).code ?? "unreadable"}`); }
    }
  }));
  for (const read of [readOpenCode, readCursor]) {
    try { logs.push(...read()); } catch (e) { console.error(`${read.name}: ${(e as Error).message}`); }
  }
  for (const log of logs) try { log.born = statSync(log.path).birthtimeMs; } catch { /* deleted while reading */ }

  // Resumed chats copy their history into a new file. The oldest file keeps it, and chats go before subagents.
  logs.sort((a, b) => Number(a.side) - Number(b.side) || a.born - b.born || (a.path + a.id < b.path + b.id ? -1 : 1));
  const replies = new Set<string>(), tools = new Set<string>(), turns = new Set<string>();
  const fresh = (seen: Set<string>, key: string) => !seen.has(key) && !!seen.add(key);
  for (const log of logs) {
    for (const [id, r] of log.replies) if (!fresh(replies, id) || !Number.isFinite(r.at)) log.replies.delete(id);
    for (const [id, at] of log.tools) if (!fresh(tools, id) || !Number.isFinite(at)) log.tools.delete(id);
    log.turns = log.turns.filter((t) => fresh(turns, log.app + t.at + t.hash) && Number.isFinite(t.at));
  }
  return logs.filter((l) => !l.scripted);
}

const timesOf = (l: Log) =>
  [...[...l.replies.values()].map((r) => r.at), ...l.tools.values(), ...l.turns.map((t) => t.at)].sort((a, b) => a - b);

// ---- The worklog repository

type Card = { id: string; date: string; project?: string; title: string; takeaway: string; source?: { app?: string; started_at?: string; ended_at?: string } };
type State = { seen: Record<string, string>; github?: Record<string, string> };
type Config = { backfill_since: string; projects: Record<string, string>; exclude?: { title_patterns?: string[] } };

const readJson = <T>(path: string, missing: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : missing);
const writeJson = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

function readWorklog(dir: string) {
  const cards = new Map<string, Card>();
  for (const f of filesUnder(join(dir, "cards"), (p) => p.endsWith(".json"))) {
    const card = readJson<Card | undefined>(f, undefined);
    if (card) cards.set(card.id, card);
  }
  return {
    cards,
    state: readJson<State>(join(dir, "state.json"), { seen: {} }),
    skipped: readJson<Record<string, string>>(join(dir, "skipped.json"), {}),
    config: readJson<Config>(join(dir, "config.json"), { backfill_since: iso(0), projects: {} }),
  };
}

// The first id names a new card. The others are ids another scan may have used for the same chat.
function idsOf(log: Log): string[] {
  if (log.app === "Codex") return [cardId(`codex:${log.id}`)];
  if (log.app === "OpenCode") return [cardId(`opencode:${log.id}`)];
  if (log.app === "Cursor") return [cardId(`cursor:${log.id}`)];
  if (log.app !== "Claude Code") return [cardId(`gemini:${log.id}`)];
  const remote = [...log.remoteIds].map((id) => id.replace(/^(session_|cse_)/, ""));
  return [...new Set([
    ...remote.map((id) => cardId(`session_${id}`)), cardId(`claude-local:${log.id}`),
    ...remote.map((id) => cardId(`cse_${id}`)), cardId(log.id),
  ])];
}

// ---- pending

const IDLE = 15 * MINUTE;

async function pending(dir: string) {
  const { cards, state, skipped, config } = readWorklog(dir);
  const since = Date.parse(config.backfill_since);
  const excluded = (config.exclude?.title_patterns ?? []).map((p) => p.toLowerCase());
  const chats = (await readAll()).filter((l) => !l.side).map((log) => ({ log, times: timesOf(log), ids: idsOf(log) }));

  // Some older Claude Code cards carry an id this computer never saw. Those match by start time.
  const known = new Set(chats.flatMap((c) => c.ids));
  const orphans = [...cards.values()].filter((c) => c.source?.app === "Claude Code" && c.source.started_at && !known.has(c.id));

  const left = { already_carded: 0, skipped: 0, excluded_title: 0, tiny: 0, still_running: 0 };
  const out = [];
  for (const { log, times, ids } of chats) {
    const start = times[0], end = times.at(-1);
    if (start === undefined || end === undefined || end < since || !log.turns.length) continue;
    if (ids.some((id) => id in skipped)) { left.skipped++; continue; }
    const card = ids.map((id) => cards.get(id)).find(Boolean)
      ?? (log.app === "Claude Code" ? orphans.find((c) => Math.abs(Date.parse(c.source?.started_at ?? "") - start) < 5000) : undefined);
    const seenAt = Math.max(
      ...[...ids, card?.id ?? ""].map((id) => Date.parse(state.seen[id] ?? "")).filter(Number.isFinite),
      Date.parse(card?.source?.ended_at ?? "") || 0,
    );
    // A card is worth updating once someone has typed something new, not when a log line lands late.
    const isKnown = !!card || seenAt > 0;
    if (isKnown && !(seenAt > 0 && log.turns.some((t) => t.at > seenAt + MINUTE))) { left.already_carded++; continue; }
    if (excluded.some((p) => log.title.toLowerCase().includes(p))) { left.excluded_title++; continue; }
    if (log.turns.length === 1 && log.tools.size < 3) { left.tiny++; continue; } // connection tests and quick questions
    if (Date.now() - end < IDLE) { left.still_running++; continue; }

    let active = 0;
    times.forEach((t, i) => { const gap = t - (times[i - 1] ?? t); if (gap <= 5 * MINUTE) active += gap; });
    const sum = (i: 0 | 1 | 2 | 3) => [...log.replies.values()].reduce((n, r) => n + r.tokens[i], 0);
    out.push({
      id: card?.id ?? ids[0],
      state_ids: [...new Set([...(card ? [card.id] : []), ...ids])],
      status: isKnown ? "changed" : "new",
      app: log.app.startsWith("Antigravity") ? "Antigravity" : log.app,
      ...(log.app === "Antigravity CLI" ? { surface: "cli" } : {}),
      pointer: `${log.app}|${log.path === OPENCODE || log.path === CURSOR ? log.id : tilde(log.path)}`,
      title: log.title,
      models: [...log.models],
      started_at: iso(start),
      ended_at: iso(end),
      duration_seconds: Math.round((end - start) / 1000),
      active_seconds: Math.round(active / 1000),
      turns: log.turns.length,
      tool_calls: log.tools.size,
      tokens: { input: sum(0), output: sum(1), cache_read: sum(2), cache_write: sum(3) },
    });
  }
  out.sort((a, b) => (a.started_at < b.started_at ? -1 : 1));
  const apps: Record<string, number> = {};
  for (const c of out) apps[c.app] = (apps[c.app] ?? 0) + 1;
  console.log(JSON.stringify({ pending: out.length, apps, left_out: left, chats: out }, null, 2));
}

// ---- show

async function show(pointer: string) {
  const [app, where = ""] = pointer.split("|");
  const said: { who: "Person" | "AI"; text: string }[] = [];
  const add = (who: "Person" | "AI", text: string) => { if (text.trim()) said.push({ who, text }); };
  if (app === "OpenCode") {
    const db = openDb(OPENCODE);
    if (hasTable(db, "session_v2")) {
      const parts = db.query("select data from session_part where message_id = ? and type = 'text' order by ordinal");
      for (const m of db.query("select id, type, data from session_message where session_id = ? order by seq").all(where) as Json[]) {
        const d: Json = JSON.parse(m.data);
        if (m.type === "user") add("Person", d.text ?? "");
        else if (m.type === "assistant") {
          add("AI", textOf(d.content));
          for (const p of parts.all(m.id) as Json[]) add("AI", JSON.parse(p.data).text ?? "");
        }
      }
    }
    if (!said.length && hasTable(db, "session")) {
      const parts = db.query("select data from part where message_id = ?");
      for (const m of db.query("select id, data from message where session_id = ? order by time_created").all(where) as Json[]) {
        const text = (parts.all(m.id) as Json[]).map((p) => JSON.parse(p.data)).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");
        add(JSON.parse(m.data).role === "user" ? "Person" : "AI", text);
      }
    }
    db.close();
  } else if (app === "Cursor") {
    const db = openDb(CURSOR);
    const rows = db.query("select json_extract(value, '$.type') type, json_extract(value, '$.text') text from cursorDiskKV where key like ? order by json_extract(value, '$.createdAt')").all(`bubbleId:${where}:%`) as Json[];
    for (const r of rows) add(r.type === 1 ? "Person" : "AI", r.text ?? "");
    db.close();
  } else {
    // Only files inside the known log folders can be shown.
    const path = realpathSync(untilde(where));
    if (![CLAUDE, GEMINI, ...CODEX].some((root) => existsSync(root) && path.startsWith(`${realpathSync(root)}/`)) || !/\.jsonl(\.zst)?$/.test(path)) {
      throw new Error("That pointer isn't a chat log.");
    }
    for await (const j of jsonLines(path)) {
      const p = j.payload ?? {};
      if (app === "Codex") {
        if (p.type !== "item_completed" && p.type !== "user_message" && p.type !== "agent_message") continue;
        const text = p.item ? (p.item.text ?? (p.item.content ?? []).map((b: Json) => b.text ?? "").join("\n")) : (p.message ?? "");
        const kind = p.item?.type ?? (p.type === "user_message" ? "UserMessage" : "AgentMessage");
        const who = kind === "UserMessage" ? "Person" : kind === "AgentMessage" ? "AI" : undefined;
        if (who && !said.slice(-3).some((s) => s.who === who && s.text === text)) add(who, text);
      } else if (app === "Claude Code") {
        const msg = claudeMessage(j);
        if (j.isSidechain) continue;
        if (j.type === "assistant") add("AI", textOf(j.message?.content));
        else if (msg?.human && isTyped(msg.text, msg.media)) add("Person", msg.text);
      } else if (j.type === "USER_INPUT" && j.source === "USER_EXPLICIT") add("Person", antigravityRequest(j.content ?? ""));
      else if (j.type === "PLANNER_RESPONSE") add("AI", j.content ?? "");
    }
  }
  // Every typed message, and the last thing the AI said before each one.
  const people = said.filter((s) => s.who === "Person").length;
  const cap = people > 40 ? 250 : people > 12 ? 500 : 1000;
  const tidy = (s: string) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\b[\w-]{32,}\b/g, "[long id]").replace(/\s+/g, " ").trim();
  said.forEach((s, i) => {
    const last = i === said.length - 1;
    if (s.who === "AI" && !last && said[i + 1]?.who === "AI") return;
    const text = tidy(s.text), max = last ? 2500 : cap;
    console.log(`${s.who}: ${text.length > max ? `${text.slice(0, max * 0.7)} … ${text.slice(-max * 0.3)}` : text}\n`);
  });
}

// ---- totals

// `null` means the online record doesn't say.
type Online = { chats: number; first: string; last: string; turns: number | null; toolCalls: number | null; tokens: number };
type Entry = { app: App; chat: 0 | 1; first: string; last: string; turns: number; toolCalls: number; tokens: number };

async function totals(dir: string) {
  const logs = await readAll();
  const byId = new Map(logs.map((l) => [`${l.app}:${l.id}`, l]));
  // A subagent's work belongs to the chat it came from.
  const root = (l: Log): string => {
    let id = l.id;
    for (let up: Log | undefined = l, hops = 0; up?.side && up.parent && hops < 20; hops++) {
      id = up.parent;
      up = byId.get(`${l.app}:${id}`);
    }
    return id;
  };
  const PREFIX: Record<App, string> = { "Claude Code": "claude-local", Antigravity: "gemini", "Antigravity CLI": "gemini", Codex: "codex", OpenCode: "opencode", Cursor: "cursor" };
  const now = new Map<string, Entry>();
  for (const log of logs) {
    const times = timesOf(log), start = times[0], end = times.at(-1);
    if (start === undefined || end === undefined) continue;
    const key = cardId(`${PREFIX[log.app]}:${root(log)}`), first = chicago.format(start), last = iso(end);
    const e = now.get(key) ?? { app: log.app, chat: 0, first, last, turns: 0, toolCalls: 0, tokens: 0 };
    if (!log.side) e.chat = 1;
    if (first < e.first) e.first = first;
    if (last > e.last) e.last = last;
    e.turns += log.turns.length;
    e.toolCalls += log.tools.size;
    for (const r of log.replies.values()) e.tokens += r.tokens.reduce((a, b) => a + b, 0);
    now.set(key, e);
  }

  // Apps delete old logs, so the ledger remembers each chat. A chat only changes when it has newer
  // activity, and its counts never go down.
  const path = join(dir, "usage-ledger.json");
  const ledger = readJson<Record<string, Entry>>(path, {});
  for (const [key, e] of now) {
    const old = ledger[key];
    if (old && e.last <= old.last) continue;
    ledger[key] = old ? {
      app: e.app, chat: old.chat || e.chat, first: old.first < e.first ? old.first : e.first, last: e.last,
      turns: Math.max(old.turns, e.turns), toolCalls: Math.max(old.toolCalls, e.toolCalls), tokens: Math.max(old.tokens, e.tokens),
    } : e;
  }
  const entries = Object.entries(ledger).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!entries.length) throw new Error("No chat logs found, so nothing was written.");
  writeFileSync(path, `{\n${entries.map(([k, e]) => `  ${JSON.stringify(k)}: ${JSON.stringify(e)}`).join(",\n")}\n}\n`);

  const all = entries.map(([, e]) => e);
  const sum = (list: Entry[], k: "chat" | "turns" | "toolCalls" | "tokens") => list.reduce((n, e) => n + e[k], 0);
  // Chats that ran only online never reach these logs. They're counted by hand in usage-online.json,
  // which leaves out any that also ran on this computer.
  const online = Object.values(readJson<Record<string, Online>>(join(dir, "usage-online.json"), {}));
  const add = (k: "chats" | "turns" | "toolCalls" | "tokens") => online.reduce((n, o) => n + (o[k] ?? 0), 0);
  const usage = {
    since: [...all, ...online].reduce((d, e) => (e.first < d ? e.first : d), "9999"),
    until: [chicago.format(Math.max(...all.map((e) => Date.parse(e.last)))), ...online.map((o) => o.last)].reduce((a, b) => (a > b ? a : b)),
    chats: sum(all, "chat") + add("chats"), turns: sum(all, "turns") + add("turns"),
    toolCalls: sum(all, "toolCalls") + add("toolCalls"), tokens: sum(all, "tokens") + add("tokens"),
  };
  writeJson(join(dir, "usage.json"), usage);
  console.log(JSON.stringify(usage, null, 2));
  for (const app of new Set(all.map((e) => e.app))) {
    const list = all.filter((e) => e.app === app);
    console.log(`${app}: ${sum(list, "chat")} chats, ${sum(list, "turns")} turns, ${sum(list, "toolCalls")} tool calls, ${(sum(list, "tokens") / 1e9).toFixed(2)}B tokens`);
  }
}

// ---- github: work done where this computer keeps no log, such as project threads in the cloud

const HISTORY = `query($owner: String!, $name: String!, $since: GitTimestamp!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
    history(first: 100, since: $since, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { oid committedDate message author { name user { login } }
        associatedPullRequests(first: 1) { nodes { number title merged } } }
    } } } } }
}`;

async function run(cmd: string[], cwd?: string) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...(cwd ? { cwd } : {}) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

type Work = { key: string; pr?: number; title: string; notes: string; at: string; claude: boolean };

async function github(dir: string) {
  const { cards, state, skipped, config } = readWorklog(dir);
  const covered = state.github ?? {};
  // Two days back, or further when the last few nights didn't run.
  const newest = Object.values(covered).sort().at(-1);
  const since = Math.max(Date.now() - 30 * DAY, Math.min(Date.now() - 2 * DAY, newest ? Date.parse(newest) : Infinity));
  // The worklog's own commits are cards, not work.
  const own = (await run(["git", "remote", "get-url", "origin"], dir)).out.trim().replace(/\.git$/, "").toLowerCase();
  const repos = Object.keys(config.projects).filter((r) => !own.endsWith(r.toLowerCase()));
  const unreachable: string[] = [], groups: Json[] = [];
  const left = { bots_and_other_people: 0, merges: 0, already_covered: 0, chat_has_card: 0 };

  await Promise.all(repos.map(async (repo) => {
    const [owner = "", name = ""] = repo.split("/");
    const days = new Map<string, Map<string, Work>>();
    for (let after = "", page = 0; page < 20; page++) {
      const args = ["gh", "api", "graphql", "-f", `query=${HISTORY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `since=${iso(since)}`];
      const res = await run(after ? [...args, "-f", `after=${after}`] : args);
      const data: Json = res.code === 0 ? JSON.parse(res.out).data : undefined;
      const history = data?.repository?.defaultBranchRef?.target?.history;
      if (!history) { unreachable.push(repo); return; }
      for (const c of history.nodes) {
        const login: string = c.author?.user?.login ?? "", message: string = c.message;
        if (login !== data.viewer.login && login !== "claude") { left.bots_and_other_people++; continue; }
        const [headline = "", ...rest] = message.split("\n");
        const pr: Json = c.associatedPullRequests.nodes.find((p: Json) => p.merged);
        const number: number | undefined = pr?.number ?? (Number(/\(#(\d+)\)$/.exec(headline)?.[1]) || undefined);
        if (!number && /^Merge (remote-tracking |branch |origin\/)/.test(headline)) { left.merges++; continue; }
        const key = cardId(`github:${repo}${number ? `#${number}` : `@${c.oid}`}`);
        if (covered[key]) { left.already_covered++; continue; }
        const sessions = [...message.matchAll(/claude\.ai\/code\/session_(\w+)/g)].map((m) => cardId(`session_${m[1]}`));
        if (sessions.some((id) => cards.has(id) || id in state.seen || id in skipped)) { left.chat_has_card++; continue; }
        const day = c.committedDate.slice(0, 10);
        const list = days.get(day) ?? new Map<string, Work>();
        days.set(day, list);
        const claude = /^(claude-session|co-authored-by: claude)\b/im.test(message);
        const old = list.get(key);
        if (old) { old.claude ||= claude; continue; }
        const notes = rest.filter((l) => !/^\s*[\w-]+:\s.*(https?:\/\/|<.*@)/.test(l) && !/^-*$/.test(l.trim())).join(" ").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
        list.set(key, { key, ...(number ? { pr: number } : {}), title: pr?.title ?? headline, notes: notes.slice(0, 400), at: c.committedDate, claude });
      }
      if (!history.pageInfo.hasNextPage) break;
      after = history.pageInfo.endCursor;
    }
    const project = config.projects[repo];
    for (const [day, list] of days) {
      const near = [...cards.values()].filter((c) => c.project === project && c.date === day);
      groups.push({ repo, project, day, existing_cards: near.map(({ id, title, takeaway }) => ({ id, title, takeaway })), work: [...list.values()] });
    }
  }));
  groups.sort((a, b) => (a.day + a.repo < b.day + b.repo ? -1 : 1));
  console.log(JSON.stringify({ since: iso(since), work: groups.reduce((n, g) => n + g.work.length, 0), unreachable: unreachable.sort(), left_out: left, groups }, null, 2));
}

// ---- mark

function mark(dir: string, kind: string, args: string[]) {
  const { state, skipped } = readWorklog(dir);
  const [at = "", reason = ""] = args;
  const ids = args.slice(kind === "github" ? 0 : kind === "skip" ? 2 : 1);
  if (!["seen", "skip", "github"].includes(kind) || !ids.length) throw new Error("usage: mark <worklog> seen|skip|github ...");
  if (ids.some((id) => !/^[0-9a-f]{12}$/.test(id))) throw new Error("Ids are 12 hex characters.");
  if (kind === "github") {
    const old = iso(Date.now() - 60 * DAY);
    state.github = Object.fromEntries(Object.entries(state.github ?? {}).filter(([, when]) => when > old));
    for (const id of ids) state.github[id] = iso(Date.now());
  } else {
    if (!Number.isFinite(Date.parse(at))) throw new Error("The time comes from ended_at.");
    for (const id of ids) if (!(Date.parse(state.seen[id] ?? "") > Date.parse(at))) state.seen[id] = at;
    if (kind === "skip") {
      if (!reason) throw new Error("A skip needs a reason.");
      for (const id of ids) skipped[id] ??= reason; // an earlier reason stays
      writeJson(join(dir, "skipped.json"), skipped);
    }
  }
  writeJson(join(dir, "state.json"), state);
  console.log(`marked ${ids.length} as ${kind}`);
}

const [command = "", target = "", ...rest] = process.argv.slice(2);
if (import.meta.main) {
  if (!target || !["pending", "show", "totals", "github", "mark"].includes(command)) {
    console.error("usage: bun aggregator/collect.ts pending|totals|github|mark <worklog>, or show <pointer>");
    process.exit(2);
  }
  if (command === "show") await show(target);
  else if (!existsSync(join(target, "config.json"))) { console.error("That folder isn't the worklog."); process.exit(2); }
  else if (command === "pending") await pending(target);
  else if (command === "totals") await totals(target);
  else if (command === "github") await github(target);
  else mark(target, rest[0] ?? "", rest.slice(1));
}
