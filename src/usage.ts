// Chats with AI, counted once from the logs on one computer. Other computers, chats that ran
// only in the cloud, and scripted runs aren't in here. Tokens include cached reads.
// The commit job never touches these, so they move only when someone counts again.
export const USAGE = {
  since: "August 13, 2026",
  until: "December 29, 2026",
  // The same dates, short enough for a heading on a phone.
  dates: "Aug 13 to Dec 29, 2026",
  chats: 1_406,
  turns: 9_968,
  toolCalls: 426_635,
  tokens: "68.2B",
};

export const USAGE_COUNTS: [string, string][] = [
  [USAGE.chats.toLocaleString("en-US"), "chats"],
  [USAGE.turns.toLocaleString("en-US"), "turns"],
  [USAGE.toolCalls.toLocaleString("en-US"), "tool calls"],
  [USAGE.tokens, "tokens"],
];

export const usageHtml = `<ul class="stats" title="Chats with AI, ${USAGE.since} to ${USAGE.until}">${USAGE_COUNTS.map(([count, what]) => `<li><b>${count}</b> ${what}</li>`).join("")}</ul>`;
export const usageText = USAGE_COUNTS.map(([count, what]) => `${count} ${what}`).join(" · ");
