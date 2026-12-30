// Chats with AI, counted every night from the logs on one computer, plus chats that ran only online,
// which are counted by hand and miss some turns and every tool call. The count lives in the private
// repository beside the cards, and the numbers below stand in until the Worker has read it.
// Other computers aren't in here. Tokens include cached reads.
export type Usage = { since: string; until: string; chats: number; turns: number; toolCalls: number; tokens: number };

export const USAGE: Usage = {
  since: "2026-08-13", until: "2026-12-29",
  chats: 1_406, turns: 9_968, toolCalls: 426_635, tokens: 68_200_000_000,
};

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

// Only these six values ever leave the file, so nothing else in it can reach a page.
export function parseUsage(raw: unknown): Usage | undefined {
  const { since, until, chats, turns, toolCalls, tokens } = (raw ?? {}) as Record<string, unknown>;
  if (!isDay(since) || !isDay(until) || !isCount(chats) || !isCount(turns) || !isCount(toolCalls) || !isCount(tokens)) return undefined;
  return { since, until, chats, turns, toolCalls, tokens };
}

const day = (iso: string, year: boolean) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
export const usageDates = (u: Usage) => `${day(u.since, u.since.slice(0, 4) !== u.until.slice(0, 4))} to ${day(u.until, true)}`;

const counts = (u: Usage): [string, string][] => [
  [u.chats.toLocaleString("en-US"), "chats"],
  [u.turns.toLocaleString("en-US"), "turns"],
  [u.toolCalls.toLocaleString("en-US"), "tool calls"],
  [`${(u.tokens / 1e9).toFixed(1)}B`, "tokens"],
];

export const usageItems = (u: Usage) => counts(u).map(([count, what]) => `<li><b>${count}</b> ${what}</li>`).join("");
export const usageHtml = (u: Usage) => `<ul class="stats" data-usage title="Chats with AI, ${usageDates(u)}">${usageItems(u)}</ul>`;
export const usageText = (u: Usage) => counts(u).map(([count, what]) => `${count} ${what}`).join(" · ");
