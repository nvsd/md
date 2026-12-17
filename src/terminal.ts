// Terminal-friendly file-explorer output for curl, HTTPie, and Wget.
import { acceptQuality, normFolder, type ListedFile, type ListedFolder, type SiteConfig } from "./shared";

export type TerminalFile = ListedFile;
export type TerminalFolder = ListedFolder;
export type TerminalOptions = {
  origin: string;
  folder?: string;
  color: boolean;
  site?: Pick<SiteConfig, "host" | "name">;
  host?: string;
  name?: string;
};

const TERMINAL_UA = /\b(?:curl|httpie|wget)\//i;

export function isTerminalClient(req: Request): boolean {
  if (!TERMINAL_UA.test(req.headers.get("user-agent") ?? "")) return false;
  const accept = req.headers.get("accept") ?? "";
  const plain = acceptQuality(accept, "text/plain");
  const html = acceptQuality(accept, "text/html");
  const md = acceptQuality(accept, "text/markdown");
  return !(html > 0 && html >= plain) && !(md > 0 && md >= plain);
}

const stripCtrl = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
const style = (text: string, code: string, color: boolean) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const link = (label: string, url: string, color: boolean) => {
  const cleanLabel = stripCtrl(label);
  const cleanUrl = stripCtrl(url);
  return color ? `\x1b]8;;${cleanUrl}\x1b\\${cleanLabel}\x1b]8;;\x1b\\` : cleanLabel;
};
const displayPath = (folder: string, path: string) => stripCtrl(path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path);
const latestDate = (values: string[]) => stripCtrl(values.reduce((a, b) => (b > a ? b : a), "")) || "          ";

export function renderTerminalIndex(
  folders: TerminalFolder[],
  counts: Record<string, number>,
  opts: TerminalOptions,
): string {
  const origin = stripCtrl(opts.origin.replace(/\/+$/, ""));
  const filter = opts.folder ? stripCtrl(normFolder(opts.folder)) : "";
  const list = filter ? folders.filter((f) => f.name === filter) : folders;
  const { color } = opts;
  const host = stripCtrl(opts.host ?? opts.site?.host ?? new URL(origin).host);
  const name = stripCtrl(opts.name ?? opts.site?.name ?? "");

  const bold = (s: string) => style(s, "1", color);
  const dim = (s: string) => style(s, "2", color);
  const lines: string[] = [];

  if (filter) {
    lines.push(`${link(host, `${origin}/`, color)} / ${bold(filter + "/")}`);
    if (list[0]?.about) lines.push(dim(stripCtrl(list[0].about)));
  } else {
    lines.push(name ? `${bold(link(host, `${origin}/`, color))}  ${dim(name)}` : bold(link(host, `${origin}/`, color)));
  }
  lines.push("");

  if (!list.length) {
    lines.push(dim("No files here."));
    return lines.join("\n") + "\n";
  }

  // Compute column width from plain visible labels so ANSI/OSC 8 never breaks alignment.
  let nameWidth = 24;
  for (const folder of list) {
    nameWidth = Math.max(nameWidth, folder.name.length + 1);
    for (const file of folder.files) {
      nameWidth = Math.max(nameWidth, 4 + displayPath(folder.name, file.path).length);
    }
  }
  nameWidth += 2;

  const visitWidth = 7;
  const row = (styled: string, plainLen: number, created: string, updated: string, visits: number) =>
    `${styled}${" ".repeat(Math.max(1, nameWidth - plainLen))}${dim(created.padEnd(12))}${dim(updated.padEnd(12))}${dim(visits.toLocaleString("en-US").padStart(visitWidth))}`;

  lines.push(dim("Name".padEnd(nameWidth) + "Created".padEnd(12) + "Updated".padEnd(12) + "Visits".padStart(visitWidth)));

  let firstFilePath: string | undefined;
  for (let fi = 0; fi < list.length; fi++) {
    const folder = list[fi];
    const dirPlain = `${folder.name}/`;
    const folderVisits = folder.files.reduce((sum, f) => sum + (counts[f.path] ?? 0), 0);
    lines.push(row(
      bold(link(dirPlain, `${origin}/${dirPlain}`, color)),
      dirPlain.length,
      latestDate(folder.files.map((f) => f.date)),
      latestDate(folder.files.map((f) => f.updated)),
      folderVisits,
    ));

    for (let i = 0; i < folder.files.length; i++) {
      const file = folder.files[i];
      if (!firstFilePath) firstFilePath = file.path;
      const branch = i === folder.files.length - 1 ? "└── " : "├── ";
      const rel = displayPath(folder.name, file.path);
      lines.push(row(
        `${dim(branch)}${link(rel, `${origin}/${file.path}`, color)}`,
        branch.length + rel.length,
        file.date,
        file.updated,
        counts[file.path] ?? 0,
      ));
    }

    if (fi < list.length - 1) lines.push("");
  }

  lines.push("");
  const sample = firstFilePath ? `curl ${origin}/${firstFilePath}` : `curl ${origin}/llms.txt`;
  const plainHint = filter ? `curl ${origin}/${filter}/?plain` : `curl ${origin}/?plain`;
  lines.push(dim(`Read a file: ${sample}`));
  lines.push(dim(`Plain text:  ${plainHint}`));

  return lines.join("\n") + "\n";
}
